// search/key-failover.ts — Multi-key API failover for search services (PC-only).
// apiKey accepts multiple keys separated by whitespace/commas (must match Android KeyRoulette.splitKey /[\s,]+/).
// Automatically fails over to the next key on 401/403/429.

import { textBody } from "../model-providers";

/** Split multiple API keys by whitespace/comma, deduplicating in order (matches Android KeyRoulette). */
export function splitSearchApiKeys(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const key = part.trim();
    if (key && !seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
}

/** Whether status code is retryable with another key: 401/403 (auth) or 429 (rate limit/quota). */
export function isSearchKeyError(status: number): boolean {
  return status === 401 || status === 403 || status === 429;
}

/** Retryable key error; withSearchKeyFailover only switches keys on this error type. */
export class SearchKeyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "SearchKeyError";
    this.status = status;
  }
}

/** Throw SearchKeyError for key-retryable statuses, or plain Error otherwise. */
export function throwSearchStatus(status: number, detail: string): never {
  if (isSearchKeyError(status)) throw new SearchKeyError(status, detail);
  throw new Error(detail);
}

/**
 * Multi-key failover: tries keys sequentially on SearchKeyError; non-key errors or final failure rethrow.
 */
export async function withSearchKeyFailover<T>(
  rawKey: string,
  fn: (apiKey: string) => Promise<T>,
): Promise<T> {
  const keys = splitSearchApiKeys(rawKey);
  if (keys.length === 0) throw new SearchKeyError(0, "API Key is empty");
  for (let i = 0; i < keys.length; i++) {
    try {
      return await fn(keys[i]);
    } catch (e) {
      if (i === keys.length - 1 || !(e instanceof SearchKeyError)) throw e;
    }
  }
  throw new Error("withSearchKeyFailover: unreachable");
}

/** Mask an API key for test output, keeping only leading/trailing characters. */
export function maskSearchKey(key: string): string {
  const k = key.trim();
  if (k.length === 0) return "";
  if (k.length <= 4) return `${k[0]}***`;
  if (k.length <= 8) return `${k.slice(0, 2)}***${k.slice(-2)}`;
  return `${k.slice(0, 3)}***${k.slice(-3)}`;
}

/** Normalize per-key test errors into i18n failure codes. */
export function searchKeyFailCode(e: unknown): string {
  if (e instanceof SearchKeyError) {
    if (e.status === 401 || e.status === 403) return "auth_invalid";
    if (e.status === 429) return "quota_exhausted";
    return "key_error";
  }
  // Non-SearchKeyError (network/DNS/5xx/parse): still recorded per key in test mode.
  return "network";
}

/** issue11: preserve truncated raw error message alongside failure code for troubleshooting. */
export function searchKeyFailDetail(e: unknown): string {
  const base = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  const cause = e instanceof Error && e.cause ? ` (${String((e.cause as Error)?.message ?? e.cause)})` : "";
  return `${base}${cause}`.slice(0, 500);
}

/**
 * Multi-key test mode: runs exec for every key without short-circuiting so settings can show per-key health.
 */
export async function testAllSearchKeys(
  rawKey: string,
  exec: (apiKey: string) => Promise<void>,
): Promise<Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }>> {
  const keys = splitSearchApiKeys(rawKey);
  if (keys.length === 0) throw new SearchKeyError(0, "API Key is empty");
  const entries: Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }> = [];
  for (const key of keys) {
    try {
      await exec(key);
      entries.push({ key: maskSearchKey(key), status: "ok" });
    } catch (e) {
      entries.push({ key: maskSearchKey(key), status: "fail", failCode: searchKeyFailCode(e), detail: searchKeyFailDetail(e) });
    }
  }
  return entries;
}

/**
 * Wrap multi-key test for a search service; overall status is ok if any key succeeds.
 */
export async function runSearchKeyTestResult(
  name: string,
  endpoint: string,
  rawKey: string,
  exec: (apiKey: string) => Promise<string>,
): Promise<{
  status: "ok" | "fail";
  name: string;
  endpoint: string;
  preview: string;
  keys: Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }>;
}> {
  let successPreview = "";
  const keys = await testAllSearchKeys(rawKey, async (k) => {
    const text = await exec(k);
    if (!successPreview) successPreview = text;
  });
  const anyOk = keys.some((e) => e.status === "ok");
  return {
    status: anyOk ? "ok" : "fail",
    name,
    endpoint,
    preview: successPreview ? textBody(successPreview) : "",
    keys,
  };
}
