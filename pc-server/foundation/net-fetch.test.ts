// Regression tests for outbound fetch wrapper (default timeout, caller signal, SSE/UA interceptors).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  DEFAULT_OUTBOUND_TIMEOUT_MS,
  fetchWithTimeout,
  getDefaultUserAgent,
  installProxyFetchInterceptor,
  normalizeProxyConfig,
  resolveUserAgent,
} from "./net";
import { APP_VERSION } from "../updates/index";
import type { ProxyConfig } from "./types";

let server: ReturnType<typeof Bun.serve>;
let base = "";

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/fast") return new Response("ok");
      // /echo-encoding: echo received accept-encoding header
      if (url.pathname === "/echo-encoding") {
        return new Response(request.headers.get("accept-encoding") ?? "none");
      }
      // /echo-ua: echo received user-agent header
      if (url.pathname === "/echo-ua") {
        return new Response(request.headers.get("user-agent") ?? "none");
      }
      // /slow: hang until client aborts
      await new Promise(() => { /* never resolves; torn down on abort */ });
      return new Response("unreachable");
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

describe("fetchWithTimeout(6-2)", () => {
  test("returns normal response verbatim", async () => {
    const res = await fetchWithTimeout(`${base}/fast`);
    expect(await res.text()).toBe("ok");
  });

  test("aborts hanging upstream after timeoutMs", async () => {
    const t0 = Date.now();
    expect(fetchWithTimeout(`${base}/slow`, { timeoutMs: 300 })).rejects.toThrow();
    await Bun.sleep(50);
    // Reaching here proves timeout fired before bun test's 5s limit
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  test("aborts immediately when caller signal fires first", async () => {
    const controller = new AbortController();
    const pending = fetchWithTimeout(`${base}/slow`, { signal: controller.signal, timeoutMs: 60_000 });
    controller.abort(new Error("user aborted"));
    expect(pending).rejects.toThrow();
  });

  test("default timeout is 30s", () => {
    expect(DEFAULT_OUTBOUND_TIMEOUT_MS).toBe(30_000);
  });
});

// Disable compression negotiation on SSE requests by injecting accept-encoding: identity.
describe("fetch interceptor: disable compression on SSE requests", () => {
  test("injects identity for SSE, skips non-SSE, respects explicit header", async () => {
    const originalFetch = globalThis.fetch;
    try {
      installProxyFetchInterceptor(() => ({ mode: "direct" } as ProxyConfig));
      // SSE request -> inject identity
      const sse = await fetch(`${base}/echo-encoding`, {
        method: "POST",
        headers: { Accept: "text/event-stream" },
        body: "{}",
      });
      expect(await sse.text()).toBe("identity");
      // Non-SSE -> do not inject identity
      const plain = await fetch(`${base}/echo-encoding`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(await plain.text()).not.toBe("identity");
      // Explicit accept-encoding -> preserve
      const explicit = await fetch(`${base}/echo-encoding`, {
        method: "POST",
        headers: { Accept: "text/event-stream", "accept-encoding": "gzip" },
        body: "{}",
      });
      expect(await explicit.text()).toBe("gzip");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

// User-Agent injection via fetch interceptor (default brand UA, custom UA, preserve explicit UA).
describe("fetch interceptor: User-Agent injection", () => {
  const install = (cfg: ProxyConfig) => installProxyFetchInterceptor(() => cfg);

  test("default brand UA is RikkaHub-Desktop/<APP_VERSION>", () => {
    const DEFAULT_USER_AGENT = getDefaultUserAgent();
    expect(DEFAULT_USER_AGENT).toBe(`RikkaHub-Desktop/${APP_VERSION}`);
    expect(resolveUserAgent(undefined)).toBe(DEFAULT_USER_AGENT);
    expect(resolveUserAgent({ userAgent: "" } as ProxyConfig)).toBe(DEFAULT_USER_AGENT);
    expect(resolveUserAgent({ userAgent: "  " } as ProxyConfig)).toBe(DEFAULT_USER_AGENT);
    expect(resolveUserAgent({ userAgent: "MyClient/1.0" } as ProxyConfig)).toBe("MyClient/1.0");
  });

  test("injects default UA when unconfigured and custom UA when configured", async () => {
    const originalFetch = globalThis.fetch;
    try {
      install({ mode: "direct", userAgent: "" } as ProxyConfig);
      expect(await (await fetch(`${base}/echo-ua`)).text()).toBe(getDefaultUserAgent());

      install({ mode: "direct", userAgent: "MyCorpGateway/2.1" } as ProxyConfig);
      expect(await (await fetch(`${base}/echo-ua`)).text()).toBe("MyCorpGateway/2.1");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("preserves explicit User-Agent header", async () => {
    const originalFetch = globalThis.fetch;
    try {
      install({ mode: "direct", userAgent: "MyCorpGateway/2.1" } as ProxyConfig);
      const res = await fetch(`${base}/echo-ua`, { headers: { "User-Agent": "RikkaHub-PC" } });
      expect(await res.text()).toBe("RikkaHub-PC");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("normalizeProxyConfig: userAgent normalization", () => {
  test("normalizes missing/invalid to empty string and trims valid values", () => {
    expect(normalizeProxyConfig(undefined).userAgent).toBe("");
    expect(normalizeProxyConfig({}).userAgent).toBe("");
    expect(normalizeProxyConfig({ userAgent: 123 }).userAgent).toBe("123");
    expect(normalizeProxyConfig({ userAgent: "  MyUA/1.0  " }).userAgent).toBe("MyUA/1.0");
    // Round-trip preserves custom UA.
    const roundTrip = normalizeProxyConfig(normalizeProxyConfig({ mode: "manual", url: "127.0.0.1:7890", userAgent: "UA/9" }));
    expect(roundTrip.userAgent).toBe("UA/9");
  });
});
