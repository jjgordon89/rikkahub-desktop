// pi-engine/llm-request-log.ts — Route workspace LLM requests into unified request logging.
//
// Wraps global fetch with an AsyncLocalStorage-scoped interceptor matching only the active
// LLM target origin, avoiding double-logging tool/MCP fetches or chat-engine fetches.
// Installed after installProxyFetchInterceptor so timing covers proxy and retries.

import { AsyncLocalStorage } from "node:async_hooks";
import { addLog } from "../api/logs";

export type LlmLogContext = {
  providerId: string;
  providerName: string;
  /** LLM endpoint origin (scheme+host+port); more stable than baseUrl path across engines. */
  origin: string;
};

const als = new AsyncLocalStorage<LlmLogContext>();

/** Runner entry point: scope a generation (prompt/compact) inside an ALS log context. */
export function runWithLlmRequestLog<T>(context: LlmLogContext | null, fn: () => T): T {
  if (!context) return fn();
  return als.run(context, fn);
}

/** Extract origin from provider.baseUrl; returns null if invalid. */
export function llmLogContextFor(provider: { id: string; name: string; baseUrl: string }): LlmLogContext | null {
  try {
    return { providerId: provider.id, providerName: provider.name, origin: new URL(provider.baseUrl).origin };
  } catch {
    return null;
  }
}

const RESPONSE_BODY_LIMIT = 2000;

let installed = false;

/** Install the workspace LLM log wrapper (idempotent; must run after installProxyFetchInterceptor). */
export function installLlmRequestLogInterceptor(): void {
  if (installed) return;
  installed = true;
  const inner = globalThis.fetch;
  globalThis.fetch = function (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
    const ctx = als.getStore();
    if (!ctx) return inner(input, init);
    const target = typeof input === "string" ? input : input instanceof URL ? input.href : input instanceof Request ? input.url : "";
    if (!target.startsWith(ctx.origin)) return inner(input, init);
    const started = Date.now();
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const requestBody = typeof init?.body === "string" ? init.body : undefined;
    const promise = inner(input, init);
    void promise.then(
      async (response) => {
        let errorBody: string | undefined;
        if (!response.ok) {
          try {
            errorBody = (await response.clone().text()).slice(0, RESPONSE_BODY_LIMIT);
          } catch {
            // Ignore body read errors so logging still completes.
          }
        }
        addLog({
          providerId: ctx.providerId,
          providerName: ctx.providerName,
          url: target,
          ok: response.ok,
          status: response.status,
          kind: "provider:agent",
          durationMs: Date.now() - started,
          method,
          requestBody,
          responseHeaders: Object.fromEntries(response.headers.entries()),
          ...(errorBody !== undefined ? { responseBody: errorBody, error: errorBody } : {}),
        });
      },
      (err: unknown) => {
        addLog({
          providerId: ctx.providerId,
          providerName: ctx.providerName,
          url: target,
          ok: false,
          status: 0,
          kind: "provider:agent",
          durationMs: Date.now() - started,
          method,
          requestBody,
          error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
        });
      },
    );
    return promise;
  } as typeof fetch;
}
