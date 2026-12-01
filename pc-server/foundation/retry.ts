// foundation/retry.ts — Generic retry primitive (ledger §4.3)
// Rule: pure functions, no business state; shared by outbound requests with HTTP retry semantics.
//
// Originated from TTS reliability (matching Android TtsController.synthesizeWithRetry + TTSProviderException),
// written as a domain-agnostic primitive for one-shot outbound calls (TTS/ASR/search/image)
// where 400/401 are non-retryable and 408/429/5xx/transient network errors are retryable.
// Does not wrap LLM streaming paths (which would break streaming).
//
// Timing: backoff uses setTimeout and respects AbortSignal — when an outer watchdog
// (fetchWithTimeout combined signal) aborts, waiting terminates immediately with AbortError
// instead of retrying a canceled request.

/** Retryable HTTP status predicate: 408 Timeout / 429 Rate Limit / 5xx Server Error. Others (400/401/403...)
 *  are deterministic errors and throw immediately. Matches Android TTSProviderException.isRetryable. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/** Non-2xx outbound HTTP error, preserving statusCode for retry decisions.
 *  (Matches Android TTSProviderException: message + statusCode + isRetryable.) */
export class RetryableHttpError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "RetryableHttpError";
    this.statusCode = statusCode;
  }
  get isRetryable(): boolean {
    return isRetryableHttpStatus(this.statusCode);
  }
}

/** Default predicate: transient network errors (non-HTTP fetch rejections) are retryable; HTTP errors use statusCode. */
export function isRetryableHttpError(err: unknown): boolean {
  if (err instanceof RetryableHttpError) return err.isRetryable;
  // Errors without statusCode (fetch failed / ECONNRESET / timeout) are treated as transient network issues.
  return true;
}

export interface RetryOptions {
  /** Max attempts (including initial). Default 3 = initial + 2 retries, matching Android MAX_SYNTHESIS_ATTEMPTS. */
  maxAttempts?: number;
  /** Base backoff in ms. Retry n waits baseMs * 2^(n-1): 500 -> 1000 -> 2000... Default 500. */
  baseDelayMs?: number;
  /** Abort signal (outer watchdog / user cancel). Firing during wait rejects with AbortError immediately. */
  signal?: AbortSignal;
  /** Custom retryability predicate. Returning false throws immediately. Default: isRetryableHttpError. */
  shouldRetry?: (err: unknown) => boolean;
  /** Callback before each retry (logging/metrics). attempt is upcoming attempt (>=2), delayMs is backoff waited. */
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

function abortError(): Error {
  return new DOMException("The operation was aborted", "AbortError");
}

/** Backoff sleep interruptible by signal. */
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Retry an async operation with exponential backoff until success, non-retryable error, limit, or abort. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 500,
    signal,
    shouldRetry = isRetryableHttpError,
    onRetry,
  } = options;
  let attempt = 1;
  while (true) {
    if (signal?.aborted) throw abortError();
    try {
      return await fn(attempt);
    } catch (err) {
      // Cancellation is not a failure; rethrow as-is without retrying.
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      if (signal?.aborted) throw abortError();
      if (!shouldRetry(err) || attempt >= maxAttempts) throw err;
      const retryDelayMs = baseDelayMs * 2 ** (attempt - 1);
      onRetry?.({ attempt: attempt + 1, delayMs: retryDelayMs, error: err });
      await delay(retryDelayMs, signal);
      attempt += 1;
    }
  }
}
