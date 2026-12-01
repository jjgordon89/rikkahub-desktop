// model-providers/auth/resolve.test.ts — Dual-track tests for resolveProviderAuthForProvider (apiKey vs OAuth).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { resolveProviderAuthForProvider } from "./resolve";
import { overrideOAuthFlow } from "./flows";
import { setState, state } from "../../persistence/json-store";
import { defaultSettings } from "../../app-config/defaults";
import type { Provider } from "../../foundation/types";

function makeProvider(overrides: Partial<Provider>): Provider {
  return {
    id: "p1",
    type: "openai",
    enabled: true,
    name: "Test",
    builtIn: false,
    shortDescription: "",
    description: "",
    apiKey: "sk-test",
    baseUrl: "https://api.example.com",
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
    ...overrides,
  } as Provider;
}

describe("resolveProviderAuthForProvider", () => {
  beforeEach(() => setState({ settings: structuredClone(defaultSettings()) } as any));
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  test("apiKey provider: headers identical to providerHeaders()", async () => {
    const provider = makeProvider({ authMode: "apiKey", apiKey: "sk-live" });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers).toEqual({ Authorization: "Bearer sk-live" });
    expect(resolved.baseUrl).toBeUndefined();
  });

  test("claude apiKey provider: x-api-key + anthropic-version", async () => {
    const provider = makeProvider({ type: "claude", authMode: "apiKey", apiKey: "sk-ant" });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers).toEqual({ "x-api-key": "sk-ant", "anthropic-version": "2023-06-01" });
  });

  test("chatCapable:false subscription (Claude Pro/Max) is rejected on host path (workspace-only)", async () => {
    // Host engine paths (chat/auxiliary/image/checks) are gated here; pi workspace uses createPiCredentialStore.
    const provider = makeProvider({
      authMode: "oauth",
      oauth: {
        flow: "anthropic",
        signedInAt: 1,
        credential: { type: "oauth", access: "ant-acc", refresh: "ant-ref", expires: Date.now() + 3600_000 },
      },
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    try {
      await resolveProviderAuthForProvider(provider);
      throw new Error("expected gate rejection");
    } catch (error) {
      expect((error as Error).message).toContain("only available in workspace mode");
    }
  });

  test("oauth provider with credential: resolves via pi-ai (offline toAuth)", async () => {
    // Inject fake toAuth to keep test strictly offline.
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => { throw new Error("not in test"); },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      oauth: {
        flow: "openai-codex",
        credential: { type: "oauth", access: "a", refresh: "r", expires: 9999999999000 },
        signedInAt: 1,
      },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(resolved.headers.Authorization).toBe("Bearer a");
  });

  test("oauth provider without credential row in state: throws", async () => {
    // authMode=oauth without matching provider/oauth row -> throws.
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60000 }, signedInAt: 1 },
      apiKey: "",
    });
    // Omit provider from state so readCredential returns undefined.
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow();
  });

  test("signed-out subscription provider (authMode=oauth, no oauth row): fails fast without apiKey fallback", async () => {
    // Must throw OAuth credential unavailable rather than falling back to empty Bearer.
    const provider = makeProvider({
      id: "f9622c8b-5037-4540-b875-3d301521367b", // Kimi Code preset id
      authMode: "oauth",
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow("OAuth credential unavailable");
  });

  test("oauth provider with unknown flow: throws", async () => {
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "unknown-flow" as any, credential: { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    await expect(resolveProviderAuthForProvider(provider)).rejects.toThrow("not registered");
  });

  test("credential in refresh window (<5min): refreshes once under lock, persists rotated refresh token", async () => {
    // Verifies single locked refresh, CAS persistence of rotated refresh token, and no redundant refresh.
    let refreshCalls = 0;
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return { type: "oauth", access: `a-${refreshCalls}`, refresh: `r-${refreshCalls}`, expires: Date.now() + 30 * 60_000 };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a-old", refresh: "r-old", expires: Date.now() + 60_000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider);
    expect(refreshCalls).toBe(1);
    expect(resolved.headers.Authorization).toBe("Bearer a-1");
    expect(state.settings.providers[0]?.oauth?.credential?.refresh).toBe("r-1");
    const again = await resolveProviderAuthForProvider(state.settings.providers[0]);
    expect(refreshCalls).toBe(1);
    expect(again.headers.Authorization).toBe("Bearer a-1");
  });

  test("minOAuthValidityMs requiring longer margin triggers refresh even outside default 5min window", async () => {
    let refreshCalls = 0;
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => {
        throw new Error("not in test");
      },
      refresh: async () => {
        refreshCalls += 1;
        return { type: "oauth", access: "a-fresh", refresh: "r-fresh", expires: Date.now() + 30 * 60_000 };
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const provider = makeProvider({
      authMode: "oauth",
      // 6 min until expiry: > 5min default, < 10min requested -> must refresh.
      oauth: { flow: "openai-codex", credential: { type: "oauth", access: "a-old", refresh: "r-old", expires: Date.now() + 6 * 60_000 }, signedInAt: 1 },
      apiKey: "",
    });
    setState({ ...state, settings: { ...state.settings, providers: [provider] } } as any);
    const resolved = await resolveProviderAuthForProvider(provider, { minOAuthValidityMs: 10 * 60_000 });
    expect(refreshCalls).toBe(1);
    expect(resolved.headers.Authorization).toBe("Bearer a-fresh");
  });
});
