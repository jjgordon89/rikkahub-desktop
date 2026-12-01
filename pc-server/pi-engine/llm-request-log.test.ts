// Workspace LLM request logging tests: ALS context scoping, origin matching, and streaming/error logging.
// Offline test: stubs globalThis.fetch before installing the interceptor.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import * as actualLogs from "../api/logs";

const logged: Array<Record<string, unknown>> = [];
mock.module("../api/logs", () => ({ ...actualLogs, addLog: (entry: Record<string, unknown>) => logged.push(entry) }));

const { installLlmRequestLogInterceptor, llmLogContextFor, runWithLlmRequestLog } = await import("./llm-request-log");

// Fake inner fetch captured by the interceptor closure.
let fakeResponder: (url: string) => Response | Promise<Response> = () => new Response("ok", { status: 200 });
// Async wrapper so thrown responder errors become rejected promises like real fetch.
const fakeFetch = (async (input: string | URL | Request) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return fakeResponder(url);
}) as typeof fetch;
// Scope globalThis.fetch stubbing to beforeAll/afterAll so it does not interfere with other test files.
let realFetch: typeof fetch;
beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  installLlmRequestLogInterceptor(); // Captures fakeFetch as inner (idempotent)
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const CTX = { providerId: "p1", providerName: "Test Provider", origin: "https://api.example.com" };

async function flushLogs(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("workspace LLM request log wrapper", () => {
  test("llmLogContextFor extracts origin and returns null for invalid baseUrl", () => {
    expect(llmLogContextFor({ id: "a", name: "n", baseUrl: "https://api.moonshot.cn/v1" })).toEqual({
      providerId: "a",
      providerName: "n",
      origin: "https://api.moonshot.cn",
    });
    expect(llmLogContextFor({ id: "a", name: "n", baseUrl: "not-a-url" })).toBeNull();
  });

  test("logs matching origin inside ALS context (kind=provider:agent)", async () => {
    logged.length = 0;
    fakeResponder = () => new Response("stream...", { status: 200 });
    await runWithLlmRequestLog(CTX, () =>
      fetch("https://api.example.com/v1/chat/completions", { method: "POST", body: '{"model":"m1"}' }),
    );
    await flushLogs();
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatchObject({
      providerId: "p1",
      providerName: "Test Provider",
      url: "https://api.example.com/v1/chat/completions",
      ok: true,
      status: 200,
      kind: "provider:agent",
      method: "POST",
      requestBody: '{"model":"m1"}',
    });
    expect(typeof logged[0].durationMs).toBe("number");
  });

  test("passes through non-matching origin inside context without logging", async () => {
    logged.length = 0;
    await runWithLlmRequestLog(CTX, () => fetch("https://search.other.com/api"));
    await flushLogs();
    expect(logged.length).toBe(0);
  });

  test("passes through outside ALS context without logging", async () => {
    logged.length = 0;
    await fetch("https://api.example.com/v1/chat/completions");
    await flushLogs();
    expect(logged.length).toBe(0);
  });

  test("logs truncated error body and error field on non-2xx", async () => {
    logged.length = 0;
    fakeResponder = () => new Response('{"error":{"message":"quota exceeded"}}', { status: 429 });
    await runWithLlmRequestLog(CTX, () => fetch("https://api.example.com/v1/chat/completions", { method: "POST" }));
    await flushLogs();
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatchObject({ ok: false, status: 429 });
    expect(String(logged[0].responseBody)).toContain("quota exceeded");
    expect(String(logged[0].error)).toContain("quota exceeded");
  });

  test("logs network rejection with ok=false status=0 and rethrows", async () => {
    logged.length = 0;
    fakeResponder = () => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(runWithLlmRequestLog(CTX, () => fetch("https://api.example.com/v1/x"))).rejects.toThrow(
      "ECONNREFUSED",
    );
    await flushLogs();
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatchObject({ ok: false, status: 0 });
    expect(String(logged[0].error)).toContain("ECONNREFUSED");
  });

  test("propagates ALS context across nested async calls", async () => {
    logged.length = 0;
    fakeResponder = () => new Response("ok", { status: 200 });
    await runWithLlmRequestLog(CTX, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await fetch("https://api.example.com/v1/messages");
    });
    await flushLogs();
    expect(logged.length).toBe(1);
    expect(logged[0].url).toBe("https://api.example.com/v1/messages");
  });
});
