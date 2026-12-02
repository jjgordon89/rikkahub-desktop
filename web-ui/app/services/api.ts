import ky, { type Options, HTTPError, TimeoutError } from "ky";

interface ErrorResponse {
  error: string;
  code: number;
  /** Business error code (server foundation/errors CodedError channel; optional on legacy endpoints).
   *  Frontend looks up i18n text by code, falling back to the error field. */
  errorCode?: string;
}

interface WebAuthTokenResponse {
  token: string;
  expiresAt: number;
  queryToken?: string;
  queryExpiresAt?: number;
}

interface StoredWebAuth {
  token: string;
  expiresAt: number;
  queryToken?: string;
  queryExpiresAt?: number;
}

interface WebAuthRequiredEventDetail {
  message: string;
  code: number;
}

export class ApiError extends Error {
  code: number;
  /** Optional business error code: callers look up `errors.${errorCode}` in i18n, falling back to message. */
  errorCode?: string;

  constructor(message: string, code: number, errorCode?: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.errorCode = errorCode;
  }
}

const WEB_AUTH_STORAGE_KEY = "rikkahub:web-auth";
const WEB_AUTH_REQUIRED_EVENT = "rikkahub:web-auth-required";
const STARTUP_PENDING_EVENT = "rikkahub:startup-pending";
const WEB_AUTH_EXPIRY_SKEW_MILLIS = 10_000;
const WEB_AUTH_QUERY_KEY = "access_token";
const WEB_AUTH_QUERY_EVENT = "rikkahub:web-auth-query";
const QUERY_REFRESH_LEAD_MS = 3 * 60 * 1000;

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

function readStoredWebAuth(): WebAuthTokenResponse | null {
  if (!isBrowser()) return null;
  const raw = window.localStorage.getItem(WEB_AUTH_STORAGE_KEY);
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<StoredWebAuth>;
    if (typeof parsed.token !== "string" || typeof parsed.expiresAt !== "number") {
      return null;
    }
    return {
      token: parsed.token,
      expiresAt: parsed.expiresAt,
      queryToken: typeof parsed.queryToken === "string" ? parsed.queryToken : undefined,
      queryExpiresAt: typeof parsed.queryExpiresAt === "number" ? parsed.queryExpiresAt : undefined,
    };
  } catch {
    return null;
  }
}

function isWebAuthExpired(expiresAt: number): boolean {
  return Date.now() >= expiresAt - WEB_AUTH_EXPIRY_SKEW_MILLIS;
}

function getValidWebAuthToken(): string | null {
  const auth = readStoredWebAuth();
  if (!auth) return null;
  if (isWebAuthExpired(auth.expiresAt)) {
    clearWebAuthToken();
    return null;
  }
  return auth.token;
}

function getValidQueryToken(): string | null {
  const auth = readStoredWebAuth();
  if (!auth?.queryToken || typeof auth.queryExpiresAt !== "number") return null;
  if (isWebAuthExpired(auth.queryExpiresAt)) return null;
  return auth.queryToken;
}

function writeStoredWebAuth(auth: StoredWebAuth): void {
  if (!isBrowser()) return;
  window.localStorage.setItem(WEB_AUTH_STORAGE_KEY, JSON.stringify(auth));
}

function dispatchWebAuthRequired(detail: WebAuthRequiredEventDetail) {
  if (!isBrowser()) return;
  window.dispatchEvent(
    new CustomEvent<WebAuthRequiredEventDetail>(WEB_AUTH_REQUIRED_EVENT, { detail }),
  );
}

const kyInstance = ky.create({
  prefixUrl: "/api",
  timeout: 30000,
  hooks: {
    beforeRequest: [
      (request) => {
        const token = getValidWebAuthToken();
        if (!token || request.headers.has("Authorization")) return;
        request.headers.set("Authorization", `Bearer ${token}`);
      },
    ],
  },
});

/** Client-synthesized error codes sharing the errors.* i18n channel with CodedError. */
export const ERROR_CODE_NETWORK_UNREACHABLE = "network_unreachable";

/** Normalize network-layer failures (raw ky TypeError like "Failed to fetch")
 *  into coded ApiError instances for localized UI messages (Domain 6-1). */
function isNetworkLayerError(error: unknown): boolean {
  if (error instanceof TimeoutError) return true;
  return error instanceof TypeError;
}

async function handleError(error: unknown): Promise<never> {
  if (error instanceof HTTPError) {
    const { response } = error;
    let errorData: ErrorResponse | undefined;
    try {
      errorData = await response.json();
    } catch {
      // Ignore JSON parse error
    }
    const code = errorData?.code ?? response.status;
    const message = errorData?.error ?? error.message;
    const isAuthTokenEndpoint = response.url.includes("/api/auth/token");
    if (code === 401 && !isAuthTokenEndpoint) {
      clearWebAuthToken();
      dispatchWebAuthRequired({ message, code });
    }
    if (code === 503) {
      // R1-1: 503 may come from the startup gate while background migration runs.
      // Probe status endpoint to show migration progress; normal 503s report ready and are left alone.
      void maybeDispatchStartupPending();
    }
    throw new ApiError(message, code, errorData?.errorCode);
  }
  if (isNetworkLayerError(error)) {
    throw new ApiError(ERROR_CODE_NETWORK_UNREACHABLE, 0, ERROR_CODE_NETWORK_UNREACHABLE);
  }
  throw error;
}

export function setWebAuthToken(
  token: string,
  expiresAt: number,
  queryToken?: string,
  queryExpiresAt?: number,
): void {
  const current = readStoredWebAuth();
  writeStoredWebAuth({
    token,
    expiresAt,
    queryToken: queryToken ?? current?.queryToken,
    queryExpiresAt: queryExpiresAt ?? current?.queryExpiresAt,
  });
  if (isBrowser()) window.dispatchEvent(new Event(WEB_AUTH_QUERY_EVENT));
}

/** Renew the short-lived URL token from the session token. URLs never receive the session token. */
export async function refreshWebAuthQueryToken(): Promise<void> {
  if (!getValidWebAuthToken()) return;
  const auth = readStoredWebAuth();
  if (auth?.queryToken && typeof auth.queryExpiresAt === "number" && auth.queryExpiresAt - Date.now() > QUERY_REFRESH_LEAD_MS) {
    return;
  }
  const response = await kyInstance.post("auth/query-token").json<{ queryToken: string; queryExpiresAt: number }>();
  const session = readStoredWebAuth();
  if (!session) return;
  writeStoredWebAuth({
    ...session,
    queryToken: response.queryToken,
    queryExpiresAt: response.queryExpiresAt,
  });
  if (isBrowser()) window.dispatchEvent(new Event(WEB_AUTH_QUERY_EVENT));
}

export function onWebAuthQuery(listener: () => void): () => void {
  if (!isBrowser()) return () => {};
  window.addEventListener(WEB_AUTH_QUERY_EVENT, listener);
  return () => window.removeEventListener(WEB_AUTH_QUERY_EVENT, listener);
}

export function clearWebAuthToken(): void {
  if (!isBrowser()) return;
  window.localStorage.removeItem(WEB_AUTH_STORAGE_KEY);
}

/** For SharedWorker event channel: workers lack localStorage, so the page passes the token in hello. */
export function getWebAuthToken(): string | null {
  return getValidWebAuthToken();
}

/** For SharedWorker event channel: page clears token and triggers password gate on 401. */
export function notifyWebAuthRequired(detail: WebAuthRequiredEventDetail): void {
  clearWebAuthToken();
  dispatchWebAuthRequired(detail);
}

/** R1-1: server startup/migration status (/api/startup/status, unauthenticated). */
export interface StartupStatusInfo {
  ready: boolean;
  failed: boolean;
  phase: string;
  current: number;
  total: number;
  error: string;
}

export async function fetchStartupStatus(): Promise<StartupStatusInfo | null> {
  try {
    return await kyInstance.get("startup/status", { timeout: 5_000, retry: 0 }).json<StartupStatusInfo>();
  } catch {
    return null;
  }
}

let startupProbeInFlight = false;

/** Probe startup status after 503; broadcast only if genuinely not ready so StartupGate opens. */
async function maybeDispatchStartupPending(): Promise<void> {
  if (!isBrowser() || startupProbeInFlight) return;
  startupProbeInFlight = true;
  try {
    const status = await fetchStartupStatus();
    if (status && !status.ready) {
      window.dispatchEvent(new CustomEvent(STARTUP_PENDING_EVENT));
    }
  } finally {
    startupProbeInFlight = false;
  }
}

export function onStartupPending(listener: () => void): () => void {
  if (!isBrowser()) return () => {};
  const handler = () => listener();
  window.addEventListener(STARTUP_PENDING_EVENT, handler);
  return () => {
    window.removeEventListener(STARTUP_PENDING_EVENT, handler);
  };
}

export function onWebAuthRequired(
  listener: (detail: WebAuthRequiredEventDetail) => void,
): () => void {
  if (!isBrowser()) return () => {};

  const handler = (event: Event) => {
    const customEvent = event as CustomEvent<WebAuthRequiredEventDetail>;
    listener(customEvent.detail);
  };
  window.addEventListener(WEB_AUTH_REQUIRED_EVENT, handler);

  return () => {
    window.removeEventListener(WEB_AUTH_REQUIRED_EVENT, handler);
  };
}

export function appendWebAuthQuery(url: string): string {
  if (!isBrowser() || !url.startsWith("/api/")) return url;

  const token = getValidQueryToken();
  if (!token) {
    void refreshWebAuthQueryToken().catch(() => {});
    return url;
  }

  const [pathWithQuery, hash = ""] = url.split("#", 2);
  const separator = pathWithQuery.includes("?") ? "&" : "?";
  const encodedToken = encodeURIComponent(token);
  const nextPath = `${pathWithQuery}${separator}${WEB_AUTH_QUERY_KEY}=${encodedToken}`;
  return hash ? `${nextPath}#${hash}` : nextPath;
}

/**
 * API client with unwrapped response data
 */
const api = {
  async get<T>(url: string, options?: Options): Promise<T> {
    try {
      return await kyInstance.get(url, options).json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
  async post<T>(url: string, data?: unknown, options?: Options): Promise<T> {
    try {
      return await kyInstance
        .post(url, data === undefined ? options : { ...options, json: data })
        .json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
  async postMultipart<T>(url: string, formData: FormData, options?: Options): Promise<T> {
    try {
      return await kyInstance.post(url, { ...options, body: formData }).json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
  /** Topic 4: multipart POST with upload progress via XHR upload.onprogress (fetch/ky lack upload progress).
   *  Aligns auth headers, error parsing, and 401 password gate with kyInstance. timeout=0 for large files (7-2). */
  
  
  postMultipartWithProgress<T>(
    url: string,
    formData: FormData,
    onProgress: (percent: number) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/${url}`);
      xhr.timeout = 0;
      const token = getValidWebAuthToken();
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) {
          onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText) as T);
          } catch (parseError) {
            reject(parseError);
          }
          return;
        }
        let message = `HTTP ${xhr.status}`;
        let code = xhr.status;
        let errorCode: string | undefined;
        try {
          const data = JSON.parse(xhr.responseText) as ErrorResponse;
          message = data.error ?? message;
          code = data.code ?? code;
          errorCode = data.errorCode;
        } catch {
          // Non-JSON error body; keep HTTP status text
        }
        if (code === 401) {
          clearWebAuthToken();
          dispatchWebAuthRequired({ message, code });
        }
        reject(new ApiError(message, code, errorCode));
      };
      xhr.onerror = () =>
        reject(new ApiError(ERROR_CODE_NETWORK_UNREACHABLE, 0, ERROR_CODE_NETWORK_UNREACHABLE));
      xhr.ontimeout = () =>
        reject(new ApiError(ERROR_CODE_NETWORK_UNREACHABLE, 0, ERROR_CODE_NETWORK_UNREACHABLE));
      xhr.send(formData);
    });
  },
  async postBlob(url: string, data?: unknown, options?: Options): Promise<Response> {
    try {
      return await kyInstance.post(url, data === undefined ? options : { ...options, json: data });
    } catch (error) {
      return handleError(error);
    }
  },
  async put<T>(url: string, data?: unknown, options?: Options): Promise<T> {
    try {
      return await kyInstance
        .put(url, data === undefined ? options : { ...options, json: data })
        .json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
  async patch<T>(url: string, data?: unknown, options?: Options): Promise<T> {
    try {
      return await kyInstance
        .patch(url, data === undefined ? options : { ...options, json: data })
        .json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
  async delete<T>(url: string, options?: Options): Promise<T> {
    try {
      return await kyInstance.delete(url, options).json<T>();
    } catch (error) {
      return handleError(error);
    }
  },
};

export async function requestWebAuthToken(password: string): Promise<WebAuthTokenResponse> {
  const response = await api.post<WebAuthTokenResponse>("auth/token", { password });
  setWebAuthToken(response.token, response.expiresAt, response.queryToken, response.queryExpiresAt);
  return response;
}

// -- Built-in access password in settings (P1) --
// Status endpoint returns boolean only (no hash); password updates go through settings/web-password.
export interface WebAuthStatus {
  enabled: boolean;
  configured: boolean;
  lockedByDeployment: boolean;
}

export async function fetchWebAuthStatus(): Promise<WebAuthStatus> {
  return api.get<WebAuthStatus>("web-auth/status");
}

/** Set/change/clear access password. Empty newPassword clears it; currentPassword required if already set. */
export async function setWebPassword(input: {
  currentPassword?: string;
  newPassword: string;
}): Promise<{ status: string; configured: boolean }> {
  return api.post("settings/web-password", input);
}

/**
 * Code block "Open in browser" (desktop shell only): backend writes a temp file and opens it
 * with the OS default app (.html -> default browser), since WebView2 blocks window.open(blob:).
 
 */
export async function openCodePreviewFile(content: string, language: string): Promise<void> {
  await api.post("code-preview/open", { content, language });
}

/**
 * Domain 10-1: save export to disk in desktop shell (dataDir/exports/), returning absolute path
 * so toast can offer "Reveal in folder". Loopback-only; browser deployments use normal download.
 
 */
export async function saveExportFile(
  filename: string,
  content: string,
  encoding?: "base64",
): Promise<{ path: string; filename: string }> {
  return api.post<{ path: string; filename: string }>("exports/save", { filename, content, encoding });
}

export async function revealExportFile(path: string): Promise<void> {
  await api.post("exports/reveal", { path });
}

export interface SSEEvent<T> {
  event: string;
  data: T;
  id?: string;
}

export interface SSECallbacks<T> {
  onMessage: (event: SSEEvent<T>) => void;
  /** Fired on each failed connection attempt (may fire repeatedly with auto-reconnect). */
  onError?: (error: Error) => void;
  /** Fired on each successful connection (including reconnects; backend pushes initial snapshot on connect). */
  onOpen?: () => void;
  /** Fired once when the subscription ends permanently (abort, reconnect disabled, or fatal error). */
  onClose?: () => void;
}

export interface SSEOptions extends Options {
  signal?: AbortSignal;
  /** Auto-reconnect with exponential backoff (1s->30s, reset on any message). Enabled by default. */
  reconnect?: boolean;
}

// R6-1: SSE client liveness watchdog. Server sends `: heartbeat` every 15s; 45s (3x) of silence
// indicates a half-open dead TCP connection, aborting to trigger reconnect (matches app-events-worker).


const SSE_IDLE_TIMEOUT_MS = 45_000;

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Create an SSE connection using ky (supports auth headers).
 *
 * Built-in auto-reconnect (N-8) with exponential backoff for all long-lived subscriptions
 * (settings/conversations/detail/memory). Reconnects receive fresh initial snapshots automatically.
 * Non-recoverable 4xx errors (401 triggers password gate reload; 404 resource gone) stop reconnecting.
 
 */
async function sse<T>(
  url: string,
  callbacks: SSECallbacks<T>,
  options?: SSEOptions,
): Promise<void> {
  const { reconnect = true, ...requestOptions } = options ?? {};
  const signal = requestOptions.signal;
  let attempt = 0;

  /** Single connection attempt: returns "retry" or "fatal". */
  const connectOnce = async (): Promise<"retry" | "fatal"> => {
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    // R6-1: per-connection watchdog. Both external signal and watchdog abort the fetch controller;
    // idleTimedOut distinguishes silent timeout (retry) from external abort (fatal).
    
    const controller = new AbortController();
    let idleTimedOut = false;
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdleWatchdog = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        controller.abort();
      }, SSE_IDLE_TIMEOUT_MS);
    };

    try {
      const response = await kyInstance.get(url, {
        ...requestOptions,
        headers: {
          ...requestOptions.headers,
          Accept: "text/event-stream",
        },
        timeout: false,
        signal: controller.signal,
      });

      callbacks.onOpen?.();

      reader = response.body?.getReader();
      if (!reader) {
        throw new ApiError("Response body is not readable", 0);
      }

      const decoder = new TextDecoder();
      let buffer = "";
      let currentEvent = "message";
      let currentData = "";
      let currentId: string | undefined;

      armIdleWatchdog(); // start watchdog on connect
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdleWatchdog(); // reset on any bytes (including `: heartbeat`)

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmedLine = line.replace(/\r$/, "");
          if (trimmedLine.startsWith("event:")) {
            currentEvent = trimmedLine.slice(6).trim();
          } else if (trimmedLine.startsWith("data:")) {
            // SSE spec: strip only a single leading space after `data:`; trimming whole line corrupts whitespace
            const dataValue = trimmedLine.slice(5);
            currentData += (currentData ? "\n" : "") + (dataValue.startsWith(" ") ? dataValue.slice(1) : dataValue);
          } else if (trimmedLine.startsWith("id:")) {
            currentId = trimmedLine.slice(3).trim();
          } else if (trimmedLine === "") {
            if (currentData) {
              try {
                const data = JSON.parse(currentData) as T;
                attempt = 0;
                callbacks.onMessage({ event: currentEvent, data, id: currentId });
              } catch {
                // Ignore JSON parse error
              }
            }
            currentEvent = "message";
            currentData = "";
            currentId = undefined;
          }
        }
      }
      // Server closed stream cleanly (e.g. restart) -> retry
      return "retry";
    } catch (error) {
      // R6-1: watchdog abort means silent disconnect -> retry (must precede AbortError -> fatal check).
      
      if (idleTimedOut) return "retry";
      if (error instanceof Error && error.name === "AbortError") {
        return "fatal";
      }
      try {
        await handleError(error);
      } catch (handledError) {
        callbacks.onError?.(
          handledError instanceof Error ? handledError : new Error(String(handledError)),
        );
        // 4xx errors (except 408/429) are not recoverable: 401 triggers unlock gate, 404 means gone.
        
        if (
          handledError instanceof ApiError &&
          handledError.code >= 400 &&
          handledError.code < 500 &&
          handledError.code !== 408 &&
          handledError.code !== 429
        ) {
          return "fatal";
        }
      }
      return "retry";
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      reader?.releaseLock();
    }
  };

  try {
    while (true) {
      const outcome = await connectOnce();
      if (signal?.aborted || outcome === "fatal" || !reconnect) return;
      const delay = Math.min(1000 * 2 ** attempt, 30_000);
      attempt += 1;
      await abortableDelay(delay, signal);
      if (signal?.aborted) return;
    }
  } finally {
    callbacks.onClose?.();
  }
}

export { sse };
export default api;
