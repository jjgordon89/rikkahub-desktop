// conversations/oauth-aux-stream.test.ts — streamingOnly enforcement lock for subscription provider auxiliary calls.
// Rule: for flows declaring streamingOnly (Codex endpoints only accept SSE), fetchAuxiliaryText must use streaming collection even if caller
// omits stream (title/suggestions/prompt optimization omit stream); flows without streamingOnly
// preserve caller intent (direct non-streaming). Header/body shaping happens at the same point as main generation and is locked here too.

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-oauth-aux-test-"));

import { setState, state } from "../persistence/json-store";
import { defaultSettings } from "../app-config/defaults";
import { model } from "../model-providers";
import { overrideOAuthFlow } from "../model-providers/auth/flows";
import { fetchAuxiliaryText } from "./auxiliary";
import type { Provider } from "../foundation/types";

function oauthProvider(overrides: Partial<Provider>): Provider {
  return {
    id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
    type: "openai",
    enabled: true,
    name: "ChatGPT(Codex)",
    builtIn: true,
    shortDescription: "",
    description: "",
    apiKey: "",
    authMode: "oauth",
    oauth: {
      flow: "openai-codex",
      credential: { type: "oauth", access: "acc-x", refresh: "r-x", expires: Date.now() + 3600_000, accountId: "acct_42" },
      signedInAt: 1,
    },
    baseUrl: "https://chatgpt.com/backend-api/codex",
    useResponseApi: true,
    models: [{ id: "m1", modelId: "gpt-5-codex", name: "GPT-5 Codex" }],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...overrides,
  } as Provider;
}

function sseResponse(events: Array<{ event: string; data: unknown }>): Response {
  const text = events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

beforeEach(() => {
  // fetchAuxiliaryText calls addLog (reads state.stats/logs): test process does not run bootstrap, so seed minimal fields.
  setState({ ...state, stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} }, logs: [], settings: structuredClone(defaultSettings()) } as never);
  setState({
    ...state,
    settings: {
      ...state.settings,
      chatModelId: "m1",
      providers: [oauthProvider({})],
    },
  } as never);
  overrideOAuthFlow("openai-codex", {
    name: "Test Codex",
    login: async () => {
      throw new Error("not in test");
    },
    refresh: async () => {
      throw new Error("not in test");
    },
    toAuth: async (cred) => ({ apiKey: cred.access }),
  });
});

describe("fetchAuxiliaryText: streamingOnly flow forces streaming collection", () => {
  test("caller omits stream: Codex request still sets stream:true with full shaping and collects text from stream", async () => {
    const originalFetch = globalThis.fetch;
    let captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
    globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
      captured = { url, headers: init.headers, body: JSON.parse(init.body) };
      return sseResponse([{ event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Hi" } }]);
    }) as unknown as typeof fetch;
    try {
      const text = await fetchAuxiliaryText("m1", "summarize", "title");
      expect(text).toBe("Hi");
      const hit = captured as never as { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null;
      expect(hit?.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(hit?.body.stream).toBe(true);
      expect(hit?.body.include).toContain("reasoning.encrypted_content");
      expect("max_output_tokens" in (hit?.body ?? {})).toBe(false);
      expect(hit?.headers.Authorization).toBe("Bearer acc-x");
      expect(hit?.headers["chatgpt-account-id"]).toBe("acct_42");
      expect(hit?.headers["OpenAI-Beta"]).toBe("responses=experimental");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("flow without streamingOnly (Kimi): sends non-streaming directly when caller omits stream", async () => {
    setState({
      ...state,
      settings: {
        ...state.settings,
        providers: [
          oauthProvider({
            id: "f9622c8b-5037-4540-b875-3d301521367b",
            name: "Kimi Code",
            type: "claude",
            baseUrl: "https://api.kimi.com/coding",
            useResponseApi: false,
            oauth: {
              flow: "kimi-coding",
              credential: { type: "oauth", access: "k-acc", refresh: "k-r", expires: Date.now() + 3600_000 },
              signedInAt: 1,
            },
            models: [{ ...model("kimi-for-coding", "Kimi"), id: "k1" }],
          }),
        ],
      },
    } as never);
    overrideOAuthFlow("kimi-coding", {
      name: "Test Kimi",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        throw new Error("not in test");
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const originalFetch = globalThis.fetch;
    let captured: { body: Record<string, unknown>; headers: Record<string, string> } | null = null;
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      captured = { body: JSON.parse(init.body), headers: init.headers };
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const text = await fetchAuxiliaryText("k1", "summarize", "title");
      expect(text).toBe("ok");
      const hit = captured as never as { body: Record<string, unknown>; headers: Record<string, string> } | null;
      expect(hit?.body.stream).toBe(false);
      expect(hit?.headers.Authorization).toBe("Bearer k-acc");
      expect("x-api-key" in (hit?.headers ?? {})).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
