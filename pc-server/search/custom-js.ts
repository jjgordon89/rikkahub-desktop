// search/custom-js.ts — Opt-in, out-of-process custom_js execution with timeout.
// Scripts still receive a restricted fetch helper (SSRF-gated). Subprocess isolates
// AsyncFunction from the main server heap; it is NOT a full OS sandbox (residual FS risk).

import process from "node:process";
import type { JsonValue } from "../foundation/types";
import { fetchWithTimeout } from "../foundation/net";
import { isRecord } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { assertPublicHttpUrl, SsrfBlockedError } from "./ssrf";

export const CUSTOM_JS_TIMEOUT_MS = 15_000;
export const CUSTOM_JS_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const CUSTOM_JS_DISABLED_MESSAGE =
  "Custom JS execution is disabled. Enable it explicitly in Settings → Network → Search engines (security opt-in).";

const WORKER_ENV_FLAG = "RIKKAHUB_CUSTOM_JS_WORKER";

export function isCustomJsExecutionEnabled(): boolean {
  return state?.settings?.enableCustomJsExecution === true;
}

export function requireCustomJsExecutionEnabled(): void {
  if (!isCustomJsExecutionEnabled()) throw new Error(CUSTOM_JS_DISABLED_MESSAGE);
}

/** Scrub secrets from the child env; keep enough for Bun/runtime + outbound TLS. */
export function scrubCustomJsWorkerEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value == null) continue;
    if (/PASSWORD|SECRET|TOKEN|API[_-]?KEY|AUTH|CREDENTIAL|PRIVATE[_-]?KEY|RIKKAHUB_PASSWORD/i.test(key)) continue;
    env[key] = value;
  }
  env[WORKER_ENV_FLAG] = "1";
  // Avoid inheriting extract-worker / nested worker flags.
  delete env.RIKKAHUB_EXTRACT_WORKER;
  return env;
}

async function customJsHttpRequest(
  url: string,
  method = "GET",
  headersValue: unknown = {},
  bodyValue: unknown = null,
) {
  await assertPublicHttpUrl(url);
  const headers = isRecord(headersValue)
    ? Object.fromEntries(Object.entries(headersValue).map(([key, value]) => [key, String(value)]))
    : {};
  const body = bodyValue == null || String(method).toUpperCase() === "GET" || String(method).toUpperCase() === "HEAD"
    ? undefined
    : (typeof bodyValue === "string" ? bodyValue : JSON.stringify(bodyValue));
  const response = await fetchWithTimeout(url, {
    method: String(method || "GET").toUpperCase(),
    headers,
    body,
    redirect: "manual",
  });
  // Reject redirect targets that would escape the denylist (do not follow automatically).
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (location) {
      try {
        const next = new URL(location, url).href;
        await assertPublicHttpUrl(next);
      } catch (err) {
        if (err instanceof SsrfBlockedError) throw err;
        throw new SsrfBlockedError("Blocked redirect target");
      }
    }
    throw new Error(`Custom JS fetch refused to follow redirect (${response.status}) to a new host; fetch the final URL directly.`);
  }
  const text = await response.text();
  return {
    status: response.status,
    ok: response.ok,
    statusText: response.statusText,
    url: response.url,
    body: text,
  };
}

/** In-worker evaluation (also used by unit tests with a mocked gate). */
export async function evaluateCustomJsFunction(script: string, invocation: string, args: JsonValue[]) {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...fnArgs: unknown[]) => Promise<unknown>;
  const userFetch = async (targetUrl: string, options: Record<string, JsonValue> = {}) => {
    const response = await customJsHttpRequest(
      targetUrl,
      String(options.method ?? "GET"),
      options.headers,
      options.body,
    );
    return {
      status: response.status,
      ok: response.ok,
      statusText: response.statusText,
      url: response.url,
      text: async () => response.body,
      json: async () => JSON.parse(response.body),
    };
  };
  const fn = new AsyncFunction(
    "fetch",
    "args",
    `"use strict";\n${script}\nconst result = ${invocation}.apply(null, args);\nreturn await result;`,
  );
  return await fn(userFetch, args);
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function readLimitedText(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  for await (const chunk of streamChunks(stream)) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error(`Custom JS output exceeded ${maxBytes} bytes`);
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text;
}

/** Parent entry: require opt-in, spawn ephemeral worker, enforce timeout. */
export async function runCustomJsFunction(script: string, invocation: string, args: JsonValue[]) {
  requireCustomJsExecutionEnabled();
  const payload = JSON.stringify({ script, invocation, args });
  const child = Bun.spawn({
    cmd: [process.execPath, ...process.argv.slice(1)],
    env: scrubCustomJsWorkerEnv(),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill(); } catch { /* already exited */ }
  }, CUSTOM_JS_TIMEOUT_MS);

  try {
    child.stdin.write(payload);
    child.stdin.end();

    const [stdoutText, stderrText, exitCode] = await Promise.all([
      readLimitedText(child.stdout, CUSTOM_JS_MAX_OUTPUT_BYTES),
      readLimitedText(child.stderr, 64 * 1024).catch(() => ""),
      child.exited,
    ]);

    if (timedOut) throw new Error(`Custom JS timed out after ${CUSTOM_JS_TIMEOUT_MS}ms`);
    if (exitCode !== 0) {
      const detail = stderrText.trim() || stdoutText.trim() || `exit ${exitCode}`;
      throw new Error(`Custom JS worker failed: ${detail.slice(0, 500)}`);
    }

    let parsed: { ok?: boolean; result?: unknown; error?: string };
    try {
      parsed = JSON.parse(stdoutText);
    } catch {
      throw new Error(`Custom JS worker returned invalid JSON: ${stdoutText.slice(0, 200)}`);
    }
    if (!parsed.ok) throw new Error(String(parsed.error ?? "Custom JS failed"));
    return parsed.result as any;
  } finally {
    clearTimeout(timer);
  }
}

/** Called at server.ts entry before lock/port bind. Returns true when running as custom_js worker. */
export async function maybeRunCustomJsWorker(): Promise<boolean> {
  if (process.env[WORKER_ENV_FLAG] !== "1") return false;
  try {
    const raw = await Bun.stdin.text();
    const payload = JSON.parse(raw) as { script?: string; invocation?: string; args?: JsonValue[] };
    const script = String(payload.script ?? "");
    const invocation = String(payload.invocation ?? "");
    const args = Array.isArray(payload.args) ? payload.args : [];
    if (!script.trim() || !invocation.trim()) throw new Error("invalid custom_js worker payload");
    const result = await evaluateCustomJsFunction(script, invocation, args);
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(JSON.stringify({ ok: false, error: message }));
    process.stderr.write(`[custom-js-worker] ${message}\n`);
    process.exitCode = 1;
  }
  return true;
}
