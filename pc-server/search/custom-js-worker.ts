// search/custom-js-worker.ts — Isolated runner for custom search scripts.
// The parent mediates every fetch. This thread has no handle to application state.
// Script-visible globals are a small allowlist, so Bun, process, and the Function
// constructor are not reachable by name. A script that recovers the real constructor
// through a prototype chain can still escape this worker; it is not a separate isolate.

const SAFE_GLOBAL_KEYS = [
  "Object", "Array", "String", "Number", "Boolean", "Symbol", "BigInt",
  "Promise", "JSON", "Math", "Date", "URL", "URLSearchParams", "RegExp",
  "Map", "Set", "WeakMap", "WeakSet", "Error", "TypeError", "RangeError",
  "parseInt", "parseFloat", "isNaN", "isFinite", "encodeURIComponent", "decodeURIComponent",
  "TextEncoder", "TextDecoder", "atob", "btoa", "structuredClone", "console",
] as const;

function disabledFunction(): never {
  throw new Error("Function constructor is disabled in custom JS scripts");
}

function createSafeGlobal(fetchFn: typeof mediatedFetch): Record<string, unknown> {
  const safe: Record<string, unknown> = Object.create(null);
  for (const key of SAFE_GLOBAL_KEYS) {
    safe[key] = (globalThis as Record<string, unknown>)[key];
  }
  safe.fetch = fetchFn;
  safe.globalThis = safe;
  safe.self = safe;
  safe.Function = disabledFunction;
  safe.eval = disabledFunction;
  return safe;
}

type FetchRequest = {
  id: number;
  type: "fetch";
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
};

type StartMessage = {
  script: string;
  invocation: string;
  args: unknown[];
};

const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let nextFetchId = 1;

function mediatedFetch(url: string, options: Record<string, unknown> = {}) {
  const id = nextFetchId++;
  const headersValue = options.headers;
  const headers = headersValue && typeof headersValue === "object"
    ? Object.fromEntries(Object.entries(headersValue as Record<string, unknown>).map(([key, value]) => [key, String(value)]))
    : {};
  const method = String(options.method ?? "GET");
  const body = options.body == null ? null : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const request: FetchRequest = { id, type: "fetch", url, method, headers, body };
  const result = new Promise<unknown>((resolve, reject) => {
    pending.set(id, { resolve, reject });
    postMessage(request);
  });
  return result.then((response) => {
    const payload = response as { status: number; ok: boolean; statusText: string; url: string; body: string };
    return {
      status: payload.status,
      ok: payload.ok,
      statusText: payload.statusText,
      url: payload.url,
      text: async () => payload.body,
      json: async () => JSON.parse(payload.body),
    };
  });
}

self.onmessage = async (event: MessageEvent<StartMessage | { id: number; type: "fetch-result"; response?: unknown; error?: string }>) => {
  const data = event.data;
  if (data && typeof data === "object" && "type" in data && data.type === "fetch-result") {
    const waiter = pending.get(data.id);
    if (!waiter) return;
    pending.delete(data.id);
    if (data.error) waiter.reject(new Error(data.error));
    else waiter.resolve(data.response);
    return;
  }
  const start = data as StartMessage;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (
      fetchFn: typeof mediatedFetch,
      args: unknown[],
      safeGlobal: Record<string, unknown>,
      safeSelf: Record<string, unknown>,
      safeFunction: typeof disabledFunction,
    ) => Promise<unknown>;
    const safeGlobal = createSafeGlobal(mediatedFetch);
    const fn = new AsyncFunction(
      "fetch",
      "args",
      "globalThis",
      "self",
      "Function",
      `"use strict";\nconst Bun = undefined, process = undefined, require = undefined;\n${start.script}\nconst result = ${start.invocation}.apply(null, args);\nreturn await result;`,
    );
    const value = await fn(mediatedFetch, start.args, safeGlobal, safeGlobal, disabledFunction);
    postMessage({ type: "result", value });
  } catch (err) {
    postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
