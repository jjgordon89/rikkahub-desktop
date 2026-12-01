// Unit tests for checks: endpointFor/modelsEndpointFor URL building and upstreamHttpError formatting.
import { describe, expect, it } from "bun:test";

import { upstreamHttpError } from "../inference-engine/providers";
import { endpointFor, fetchProviderModels } from "./checks";
import { modelsEndpointFor, provider, providerHeaders } from "./index";
import { codexAccountRepository } from "./codex-oauth/repository";
import { geminiAccountRepository } from "./gemini-oauth/repository";

function make(input: Parameters<typeof provider>[0]) {
  return provider({ apiKey: "sk-test", ...input });
}

describe("fetchProviderModels: subscription providers", () => {
  it("Kimi Code returns bundled catalog without network and preserves existing ids", async () => {
    const originalFetch = globalThis.fetch;
    let networkCalls = 0;
    globalThis.fetch = (async () => {
      networkCalls += 1;
      throw new Error("network must not be touched");
    }) as unknown as typeof fetch;
    try {
      const kimi = make({
        id: "f9622c8b-5037-4540-b875-3d301521367b",
        name: "Kimi Code",
        baseUrl: "https://api.kimi.com/coding",
        type: "claude",
        apiKey: "",
        authMode: "oauth",
      });
      kimi.models = [{ ...kimi.models[0], id: "keep-k3", modelId: "k3", displayName: "K3", abilities: [], inputModalities: ["TEXT"], outputModalities: ["TEXT"], tools: [], type: "CHAT" }];
      const result = await fetchProviderModels(kimi);
      expect(networkCalls).toBe(0);
      expect(result.endpoint).toBe("bundled-catalog://kimi-coding");
      expect(result.models.length).toBeGreaterThan(0);
      expect(result.models.find((m) => m.modelId === "k3")?.id).toBe("keep-k3");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("Codex: prompts to sign in when logged out", async () => {
    const codex = make({
      id: "7ce7e322-b995-4b0c-9d48-42e08dcfcdda",
      name: "Codex",
      baseUrl: "https://chatgpt.com/backend-api",
      type: "openai",
      apiKey: "",
      authMode: "oauth",
    });
    expect(fetchProviderModels(codex)).rejects.toThrow("+ Add ChatGPT Account");
  });

  it("Codex: fetches latest models from upstream /models when signed in", async () => {
    const originalFetch = globalThis.fetch;
    const origList = codexAccountRepository.listAccounts.bind(codexAccountRepository);
    const origAcquire = codexAccountRepository.acquireAccount.bind(codexAccountRepository);

    let calledUrl = "";
    globalThis.fetch = (async (url: any) => {
      calledUrl = String(url);
      return new Response(
        JSON.stringify({
          models: [
            { slug: "gpt-5.6-luna", display_name: "ChatGPT 5.6 Luna", visibility: "list", supported_reasoning_levels: ["high"] },
            { slug: "gpt-5.6", display_name: "ChatGPT 5.6", visibility: "list" },
            { slug: "hidden-internal", display_name: "Hidden", visibility: "internal" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    codexAccountRepository.listAccounts = () => [
      { id: "acc-1", name: "User", email: "user@example.com", accessToken: "tok-123", refreshToken: "ref", expiresAt: Date.now() + 100000, enabled: true, tokenStatus: "AVAILABLE" } as any,
    ];
    codexAccountRepository.acquireAccount = async () => ({
      id: "acc-1", name: "User", email: "user@example.com", accessToken: "tok-123", refreshToken: "ref", expiresAt: Date.now() + 100000, enabled: true, tokenStatus: "AVAILABLE"
    } as any);

    try {
      const codex = make({
        id: "7ce7e322-b995-4b0c-9d48-42e08dcfcdda",
        name: "Codex",
        baseUrl: "https://chatgpt.com/backend-api",
        type: "openai",
        apiKey: "",
        authMode: "oauth",
      });
      const result = await fetchProviderModels(codex);
      expect(calledUrl).toContain("chatgpt.com/backend-api/codex/models");
      expect(result.models.some((m) => m.modelId === "gpt-5.6-luna")).toBe(true);
      expect(result.models.some((m) => m.modelId === "hidden-internal")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      codexAccountRepository.listAccounts = origList;
      codexAccountRepository.acquireAccount = origAcquire;
    }
  });

  it("Gemini OAuth: fetches latest models from upstream fetchAvailableModels when signed in", async () => {
    const originalFetch = globalThis.fetch;
    const origList = geminiAccountRepository.listAccounts.bind(geminiAccountRepository);
    const origAcquire = geminiAccountRepository.acquireAccount.bind(geminiAccountRepository);

    let calledUrl = "";
    globalThis.fetch = (async (url: any) => {
      calledUrl = String(url);
      return new Response(
        JSON.stringify({
          models: {
            "gemini-2.5-pro": { displayName: "Gemini 2.5 Pro", supportsImages: true, supportsThinking: true },
            "gemini-2.5-flash": { displayName: "Gemini 2.5 Flash", supportsImages: true },
            "gemini-3.1-pro-high": { displayName: "Gemini 3.1 Pro High" },
            "internal-model": { displayName: "Internal", isInternal: true },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    geminiAccountRepository.listAccounts = () => [
      { id: "g-1", name: "User", email: "user@gmail.com", accessToken: "tok-g", refreshToken: "ref", expiresAt: Date.now() + 100000, enabled: true, tokenStatus: "AVAILABLE" } as any,
    ];
    geminiAccountRepository.acquireAccount = async () => ({
      id: "g-1", name: "User", email: "user@gmail.com", accessToken: "tok-g", refreshToken: "ref", expiresAt: Date.now() + 100000, enabled: true, tokenStatus: "AVAILABLE"
    } as any);

    try {
      const gemini = make({
        id: "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21",
        name: "Gemini (OAuth)",
        baseUrl: "https://cloudaicompanion.googleapis.com",
        type: "google",
        apiKey: "",
        authMode: "oauth",
      });
      const result = await fetchProviderModels(gemini);
      expect(calledUrl).toContain("v1internal:fetchAvailableModels");
      expect(result.models.some((m) => m.modelId === "gemini-2.5-pro")).toBe(true);
      expect(result.models.some((m) => m.modelId === "gemini-3.1-pro-high")).toBe(false);
      expect(result.models.some((m) => m.modelId === "internal-model")).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      geminiAccountRepository.listAccounts = origList;
      geminiAccountRepository.acquireAccount = origAcquire;
    }
  });
});

describe("endpointFor URL construction", () => {
  it("claude normalization: strips trailing /v1 and appends /v1/messages consistently", () => {
    for (const baseUrl of [
      "https://api.anthropic.com/v1",
      "https://api.anthropic.com",
      "https://api.anthropic.com/v1/",
      "https://api.anthropic.com/",
    ]) {
      expect(endpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://api.anthropic.com/v1/messages",
      );
    }
    // Proxy deep path: both forms converge to /v1/messages.
    for (const baseUrl of ["https://relay.example.com/claude/v1", "https://relay.example.com/claude"]) {
      expect(endpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://relay.example.com/claude/v1/messages",
      );
    }
  });

  it("openai/google URL building is unaffected by claude normalization", () => {
    expect(endpointFor(make({ id: "o", name: "O", baseUrl: "https://api.openai.com/v1" }))).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(
      endpointFor(make({ id: "o2", name: "O", baseUrl: "https://api.openai.com/v1", useResponseApi: true })),
    ).toBe("https://api.openai.com/v1/responses");
    // Custom responsesPath applies; blank falls back to /responses.
    expect(
      endpointFor(
        make({
          id: "o2c",
          name: "O",
          baseUrl: "https://my.azure.com/openai/deployments/gpt5",
          useResponseApi: true,
          responsesPath: "/responses?api-version=2025-04-01-preview",
        }),
      ),
    ).toBe("https://my.azure.com/openai/deployments/gpt5/responses?api-version=2025-04-01-preview");
    expect(
      endpointFor(make({ id: "o2d", name: "O", baseUrl: "https://api.openai.com/v1", useResponseApi: true, responsesPath: "   " })),
    ).toBe("https://api.openai.com/v1/responses");
    expect(
      endpointFor(
        make({ id: "o3", name: "O", baseUrl: "https://x.example.com", chatCompletionsPath: "/api/chat" }),
      ),
    ).toBe("https://x.example.com/api/chat");
    // baseUrlOverride relays credential-derived baseUrl; blank falls back to preset baseUrl.
    expect(endpointFor(make({ id: "cp", name: "C", baseUrl: "https://api.individual.githubcopilot.com" }), "https://company.ghe.com")).toBe(
      "https://company.ghe.com/chat/completions",
    );
    expect(endpointFor(make({ id: "cp2", name: "C", baseUrl: "https://api.individual.githubcopilot.com" }), "   ")).toBe(
      "https://api.individual.githubcopilot.com/chat/completions",
    );
    expect(endpointFor(make({ id: "cp3", name: "C", baseUrl: "https://api.individual.githubcopilot.com", useResponseApi: true }), "https://api.business.githubcopilot.com")).toBe(
      "https://api.business.githubcopilot.com/responses",
    );
    expect(
      endpointFor(make({ id: "g", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" })),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent");
  });
});

describe("modelsEndpointFor URL construction", () => {
  it("claude normalization strips trailing /v1 and appends /v1/models; openai/google unaffected", () => {
    for (const baseUrl of ["https://api.anthropic.com/v1", "https://api.anthropic.com"]) {
      expect(modelsEndpointFor(make({ id: "c", name: "C", baseUrl, type: "claude" }))).toBe(
        "https://api.anthropic.com/v1/models",
      );
    }
    expect(modelsEndpointFor(make({ id: "o", name: "O", baseUrl: "https://api.openai.com/v1" }))).toBe(
      "https://api.openai.com/v1/models",
    );
    expect(
      modelsEndpointFor(make({ id: "g", name: "G", baseUrl: "https://generativelanguage.googleapis.com/v1beta", type: "google" })),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=100");
  });
});

describe("upstreamHttpError formatting (404 URL diagnostics)", () => {
  const p = make({ id: "e", name: "Anthropic", baseUrl: "https://api.anthropic.com", type: "claude" });

  it("404: includes final request URL and Base URL hint", () => {
    const err = upstreamHttpError(p, "https://api.anthropic.com/messages", 404, "<html>Not Found</html>");
    expect(err.message).toContain("Anthropic 404");
    expect(err.message).toContain("https://api.anthropic.com/messages");
    expect(err.message).toContain("Base URL");
    expect(err.message).toContain("<html>Not Found</html>");
    // Empty body produces no trailing newline.
    const bare = upstreamHttpError(p, "https://x/v1/messages", 404, "");
    expect(bare.message.endsWith("\n")).toBe(false);
  });

  it("non-404: keeps vendor body as-is and truncates at 500 chars", () => {
    const err = upstreamHttpError(p, "https://api.anthropic.com/v1/messages", 429, "rate limited");
    expect(err.message).toBe("Anthropic 429: rate limited");
    expect(err.message).not.toContain("Base URL");
    const long = upstreamHttpError(p, "https://x", 500, "x".repeat(600));
    expect(long.message.length).toBeLessThanOrEqual("Anthropic 500: ".length + 500);
  });
});

describe("subscription provider credential resolution (headersForProvider)", () => {
  it("apiKey provider uses providerHeaders unchanged", () => {
    const p = make({ id: "p", name: "P", baseUrl: "https://x/v1", type: "openai" });
    const h = providerHeaders(p);
    expect(h.Authorization).toBe("Bearer sk-test");
  });

  it("logged-out oauth provider sends empty Bearer via providerHeaders", () => {
    // Real OAuth injection happens in resolveProviderAuthForProvider (see resolve.test.ts).
    const p = make({ id: "p", name: "P", baseUrl: "https://x/v1", type: "openai", apiKey: "" });
    const h = providerHeaders(p);
    expect(h.Authorization).toBe("Bearer ");
  });
});

describe("providerAuthChanged: OAuth login/logout/rotation", () => {
  it("login (none -> present) is not treated as credential change", () => {
    const prev = make({ id: "t", name: "T", baseUrl: "https://x/v1" });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: Date.now(),
        credential: { type: "oauth" as const, access: "acc", refresh: "ref", expires: 9999999999000 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(false);
  });

  it("logout (present -> none) counts as credential change", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc", refresh: "ref", expires: 9999999999000 },
      },
    });
    const next = make({ id: "t", name: "T", baseUrl: "https://x/v1", authMode: "apiKey" as const });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(true);
  });

  it("refresh token rotation counts as credential change", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "old-acc", refresh: "old-ref", expires: 1 },
      },
    });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "new-acc", refresh: "new-ref", expires: 2 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(true);
  });

  it("unchanged OAuth credential (same refresh token) is not a change", () => {
    const prev = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc1", refresh: "same-ref", expires: 1 },
      },
    });
    const next = make({
      id: "t",
      name: "T",
      baseUrl: "https://x/v1",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc2", refresh: "same-ref", expires: 2 },
      },
    });
    const { providerAuthChanged } = require("./checks");
    expect(providerAuthChanged(prev, next)).toBe(false);
  });
});

describe("runProviderCheck: subscription provider shaping", () => {
  it("probe request includes credential-derived headers and shaped body", async () => {
    const store = await import("../persistence/json-store");
    const { defaultSettings } = await import("../app-config/defaults");
    const { overrideOAuthFlow } = await import("./auth/flows");
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        throw new Error("not in test");
      },
      toAuth: async (cred: { access: string }) => ({ apiKey: cred.access }),
    });
    const codex = make({
      id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a",
      name: "ChatGPT(Codex)",
      baseUrl: "https://chatgpt.com/backend-api/codex",
      type: "openai",
      useResponseApi: true,
      apiKey: "",
      authMode: "oauth" as const,
      oauth: {
        flow: "openai-codex" as const,
        signedInAt: 1,
        credential: { type: "oauth" as const, access: "acc-x", refresh: "r-x", expires: 9999999999000, accountId: "acct_42" },
      },
    });
    // runProviderCheck calls addLog (reads state.stats/logs); seed minimal state fields.
    store.setState({
      ...store.state,
      stats: { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} },
      logs: [],
      settings: { ...structuredClone(defaultSettings()), providers: [codex] },
    } as any);
    const originalFetch = globalThis.fetch;
    let captured: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null = null;
    globalThis.fetch = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
      captured = { url: _url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    try {
      const { runProviderCheck } = await import("./checks");
      const result = await runProviderCheck(codex, "non_stream", "gpt-5");
      expect(result.ok).toBe(true);
      const hit = captured as unknown as { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null;
      expect(hit).not.toBeNull();
      expect(hit!.url).toBe("https://chatgpt.com/backend-api/codex/responses");
      expect(hit!.headers.Authorization).toBe("Bearer acc-x");
      expect(hit!.headers["chatgpt-account-id"]).toBe("acct_42");
      expect(hit!.headers["OpenAI-Beta"]).toBe("responses=experimental");
      expect(hit!.headers.originator).toBe("rikkahub");
      expect((hit!.body.include as string[])).toContain("reasoning.encrypted_content");
      expect("max_output_tokens" in hit!.body).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      store.setState({ ...store.state, settings: { ...store.state.settings, providers: [] } } as any);
    }
  });
});
