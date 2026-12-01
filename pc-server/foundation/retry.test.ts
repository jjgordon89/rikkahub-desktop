// foundation/retry.test.ts — Tests for withRetry and RetryableHttpError

import { describe, expect, test } from "bun:test";
import {
  RetryableHttpError,
  isRetryableHttpError,
  isRetryableHttpStatus,
  withRetry,
} from "./retry";

describe("isRetryableHttpStatus", () => {
  test("408/429/5xx are retryable", () => {
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(502)).toBe(true);
    expect(isRetryableHttpStatus(599)).toBe(true);
  });
  test("deterministic errors (400/401/403/404/422) are not retryable", () => {
    for (const s of [400, 401, 403, 404, 422]) expect(isRetryableHttpStatus(s)).toBe(false);
  });
  test("2xx/3xx are not retryable", () => {
    expect(isRetryableHttpStatus(200)).toBe(false);
    expect(isRetryableHttpStatus(301)).toBe(false);
  });
});

describe("RetryableHttpError", () => {
  test("carries statusCode and exposes isRetryable", () => {
    expect(new RetryableHttpError("rate", 429).isRetryable).toBe(true);
    expect(new RetryableHttpError("bad key", 401).isRetryable).toBe(false);
    expect(new RetryableHttpError("boom", 500).statusCode).toBe(500);
  });
});

describe("isRetryableHttpError", () => {
  test("evaluates HTTP errors by status code", () => {
    expect(isRetryableHttpError(new RetryableHttpError("x", 503))).toBe(true);
    expect(isRetryableHttpError(new RetryableHttpError("x", 400))).toBe(false);
  });
  test("treats network errors without status code as retryable", () => {
    expect(isRetryableHttpError(new Error("fetch failed"))).toBe(true);
    expect(isRetryableHttpError(new Error("ECONNRESET"))).toBe(true);
  });
});

describe("withRetry", () => {
  test("returns immediately on first success without retrying", async () => {
    let calls = 0;
    const out = await withRetry(() => {
      calls += 1;
      return Promise.resolve("ok");
    });
    expect(out).toBe("ok");
    expect(calls).toBe(1);
  });

  test("retries with 500->1000ms backoff and succeeds on attempt 3", async () => {
    let calls = 0;
    const delays: number[] = [];
    const started = Date.now();
    const out = await withRetry(
      () => {
        calls += 1;
        if (calls < 3) return Promise.reject(new RetryableHttpError("rate", 429));
        return Promise.resolve("recovered");
      },
      { onRetry: ({ delayMs }) => delays.push(delayMs) },
    );
    expect(out).toBe("recovered");
    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1000]); // exponential backoff
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400); // 500+1000 margin
  });

  test("throws immediately on deterministic 400 error without retrying", async () => {
    let calls = 0;
    await expect(
      withRetry(() => {
        calls += 1;
        return Promise.reject(new RetryableHttpError("bad request", 400));
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(calls).toBe(1);
  });

  test("throws last error after exhausting retries", async () => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(new RetryableHttpError("server", 500));
        },
        { maxAttempts: 3, baseDelayMs: 1 },
      ),
    ).rejects.toMatchObject({ statusCode: 500 });
    expect(calls).toBe(3);
  });

  test("custom shouldRetry overrides retry predicate", async () => {
    let calls = 0;
    await expect(
      withRetry(
        () => {
          calls += 1;
          return Promise.reject(new Error("network"));
        },
        { maxAttempts: 5, baseDelayMs: 1, shouldRetry: () => false },
      ),
    ).rejects.toThrow("network");
    expect(calls).toBe(1); // blocked by custom predicate
  });

  test("aborts during backoff wait with AbortError", async () => {
    const controller = new AbortController();
    let calls = 0;
    const pending = withRetry(
      () => {
        calls += 1;
        return Promise.reject(new RetryableHttpError("rate", 429));
      },
      { maxAttempts: 5, baseDelayMs: 10_000, signal: controller.signal },
    );
    // Abort while waiting on long backoff after first failure
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1); // aborted before second attempt
  });

  test("rethrows AbortError from fn without retrying", async () => {
    let calls = 0;
    await expect(
      withRetry(() => {
        calls += 1;
        return Promise.reject(new DOMException("aborted", "AbortError"));
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  test("onRetry reports attempt number and error", async () => {
    const seen: Array<{ attempt: number; status?: number }> = [];
    await withRetry(
      (attempt) =>
        attempt < 3
          ? Promise.reject(new RetryableHttpError("e", 503))
          : Promise.resolve("done"),
      { onRetry: ({ attempt, error }) => seen.push({ attempt, status: (error as RetryableHttpError).statusCode }) },
    );
    expect(seen).toEqual([
      { attempt: 2, status: 503 },
      { attempt: 3, status: 503 },
    ]);
  });
});
