// model-providers/auth/login.test.ts — Login orchestration state machine tests.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { activeLoginEvents, cancelLogin, currentLoginEvent, initProviderAuthBroadcast, loginInProgress, logoutProvider, resumePrompt, startLogin, type ProviderAuthEvent } from "./login";
import { clearOAuthFlowOverride, overrideOAuthFlow } from "./flows";
import { setState, state } from "../../persistence/json-store";
import { defaultSettings } from "../../app-config/defaults";
import type { Provider } from "../../foundation/types";

// Preset ChatGPT (Codex subscription) fixed id from OAUTH_PROVIDER_IDS.
const CODEX_PROVIDER_ID = "98d0557b-0700-41e5-b1d6-ee875a53ae5a";

function seedOAuthProvider(): void {
  const provider: Provider = {
    id: CODEX_PROVIDER_ID,
    type: "openai",
    enabled: false,
    name: "ChatGPT",
    builtIn: true,
    shortDescription: "",
    description: "",
    apiKey: "",
    authMode: "oauth",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    useResponseApi: true,
    models: [],
    balanceOption: { enabled: false, apiPath: "", resultPath: "" },
  } as Provider;
  setState({ ...state, settings: { ...state.settings, providers: [...state.settings.providers, provider] } } as any);
}

describe("login orchestration", () => {
  const events: ProviderAuthEvent[] = [];
  beforeEach(() => {
    setState({ settings: structuredClone(defaultSettings()) } as any);
    seedOAuthProvider();
    events.length = 0;
    initProviderAuthBroadcast((e) => events.push(e));
    // Clear any flow stub injected by a previous test.
    clearOAuthFlowOverride("openai-codex");
  });
  afterEach(() => setState({ ...state, settings: { ...state.settings, providers: [] } } as any));

  test("startLogin on non-existent provider returns error", async () => {
    const result = await startLogin("nonexistent");
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain("not found");
  });

  test("startLogin on apiKey provider returns error", async () => {
    const apiKeyProvider = { ...state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)!, authMode: "apiKey" as const };
    setState({ ...state, settings: { ...state.settings, providers: [apiKeyProvider] } } as any);
    const result = await startLogin(CODEX_PROVIDER_ID);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain("not an OAuth");
  });

  test("cancelLogin on idle provider is a no-op", () => {
    cancelLogin(CODEX_PROVIDER_ID);
    expect(events.filter((e) => e.providerId === CODEX_PROVIDER_ID)).toHaveLength(0);
  });

  test("logoutProvider strips oauth, disables, and keeps the subscription shape (authMode=oauth)", async () => {
    // Seed a signed-in oauth provider row
    const providers = state.settings.providers.map((p) =>
      p.id === CODEX_PROVIDER_ID
        ? {
            ...p,
            authMode: "oauth" as const,
            enabled: true,
            oauth: { flow: "openai-codex" as const, credential: { type: "oauth", access: "a", refresh: "r", expires: 9999999999000 }, signedInAt: 1 },
          }
        : p,
    );
    setState({ ...state, settings: { ...state.settings, providers } } as any);
    const ok = logoutProvider(CODEX_PROVIDER_ID);
    expect(ok).toBe(true);
    const provider = state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID);
    expect(provider?.oauth).toBeUndefined();
    // Logout keeps authMode as oauth so the subscription card remains sign-in capable.
    expect(provider?.authMode).toBe("oauth");
    expect(provider?.enabled).toBe(false);
  });

  test("logoutProvider also clears a stale persisted oauthStatus view (legacy POST write-back)", () => {
    // Logout must also clear any legacy persisted oauthStatus field.
    const providers = state.settings.providers.map((p) =>
      p.id === CODEX_PROVIDER_ID
        ? { ...p, authMode: "oauth" as const, enabled: false, oauthStatus: { signedIn: true, flow: "openai-codex", signedInAt: 1 } }
        : p,
    );
    setState({ ...state, settings: { ...state.settings, providers } } as any);
    expect(logoutProvider(CODEX_PROVIDER_ID)).toBe(true);
    const provider = state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID) as Record<string, unknown> | undefined;
    expect(provider?.oauthStatus).toBeUndefined();
    expect(provider?.oauth).toBeUndefined();
    expect(provider?.authMode).toBe("oauth");
  });

  test("logoutProvider on a signed-out provider returns false", () => {
    expect(logoutProvider(CODEX_PROVIDER_ID)).toBe(false);
  });

  test("startLogin emits initial preparing frame so page refresh before first notify recovers panel", async () => {
    // Ensure a recoverable fallback frame exists immediately after registering an attempt, before first notify.
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        // Simulate network delay before first notify.
        await new Promise((resolve) => setTimeout(resolve, 5));
        interaction.notify({ type: "auth_url", url: "https://example.com/auth", instructions: "" });
        return { type: "oauth", access: "a", refresh: "r", expires: 9999999999000 };
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    if (!result.ok) throw new Error(result.error);
    // Fallback frame is immediately available upon startLogin return.
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(true);
    const frame = currentLoginEvent(CODEX_PROVIDER_ID);
    expect(frame).not.toBeNull();
    expect(["exchanging", "waiting_browser"]).toContain(frame!.phase);
    await result.completion;
  });

  test("startLogin returns before the flow completes; completion resolves with the outcome", async () => {
    // startLogin must return before user interaction completes.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        interaction.notify({ type: "auth_url", url: "https://example.com/auth", instructions: "" });
        await gate;
        return { type: "oauth", access: "a", refresh: "r", expires: 9999999999000 };
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    // Attempt remains active with latest frame available while flow awaits user.
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(true);
    expect(state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)?.oauth).toBeUndefined();
    expect(currentLoginEvent(CODEX_PROVIDER_ID)?.phase).toBe("waiting_browser");
    release();
    const outcome = await result.completion;
    expect(outcome.ok).toBe(true);
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(false);
    expect(currentLoginEvent(CODEX_PROVIDER_ID)).toBeNull();
    expect(state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)?.oauth?.flow).toBe("openai-codex");
  });

  test("cancel then immediately restart: the old flow's late teardown must not kill the new attempt", async () => {
    // Late rejection from an aborted attempt must not delete a newly started attempt.
    let rejectOld!: (err: Error) => void;
    let calls = 0;
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        calls += 1;
        if (calls === 1) {
          // Old flow: ignore abort until manually rejected to simulate late settlement.
          return new Promise((_, reject) => { rejectOld = reject; });
        }
        await new Promise((_, reject) => interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled"))));
        throw new Error("unreachable");
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const first = await startLogin(CODEX_PROVIDER_ID);
    if (!first.ok) throw new Error(first.error);
    cancelLogin(CODEX_PROVIDER_ID);
    const second = await startLogin(CODEX_PROVIDER_ID);
    expect(second.ok).toBe(true);
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(true);
    // Old flow rejects now (marked cancelled).
    rejectOld(new Error("Login cancelled"));
    expect((await first.completion).ok).toBe(false);
    // New attempt is still active.
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(true);
    cancelLogin(CODEX_PROVIDER_ID);
    if (second.ok) await second.completion;
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(false);
  });

  test("browser flow: manual_code prompt frame keeps the authUrl from the preceding auth_url notify", async () => {
    // Subsequent prompt frame must preserve authUrl from the preceding notify frame.
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        interaction.notify({ type: "auth_url", url: "https://auth.example/login", instructions: "" });
        const input = await interaction.prompt({ type: "manual_code", message: "paste code", placeholder: "" });
        return { type: "oauth", access: input, refresh: "r", expires: 9999999999000 };
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    if (!result.ok) throw new Error(result.error);
    // Both frames are waiting_browser and preserve authUrl.
    const frames = events.filter((e) => e.providerId === CODEX_PROVIDER_ID && e.phase === "waiting_browser");
    expect(frames).toHaveLength(2);
    expect(frames[0].authUrl).toBe("https://auth.example/login");
    expect(frames[1].authUrl).toBe("https://auth.example/login");
    expect(frames[1].message).toBe("paste code");
    // Latest frame also retains authUrl for refresh recovery.
    expect(currentLoginEvent(CODEX_PROVIDER_ID)?.authUrl).toBe("https://auth.example/login");
    // Inject manual code via resumePrompt to complete login.
    expect(resumePrompt(CODEX_PROVIDER_ID, "code-123")).toBe(true);
    expect((await result.completion).ok).toBe(true);
    expect(state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)?.oauth?.credential?.access).toBe("code-123");
  });

  test("successful login commits oauth with the resolved flowId and bundles catalog models", async () => {
    overrideOAuthFlow("openai-codex", {
      name: "Test Codex",
      login: async () => ({ type: "oauth", access: "a", refresh: "r", expires: 9999999999000 }),
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect((await result.completion).ok).toBe(true);
    const provider = state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID);
    // Flow must be resolved by startLogin, not hardcoded.
    expect(provider?.oauth?.flow).toBe("openai-codex");
    expect(provider?.authMode).toBe("oauth");
    expect(provider?.enabled).toBe(true);
    // Bundled catalog populates models with modelId and displayName.
    expect(provider?.models.length).toBeGreaterThan(0);
    expect(provider?.models[0]?.modelId).toBeTruthy();
    expect(provider?.models[0]?.displayName).toBeTruthy();
    expect(events.some((e) => e.phase === "success")).toBe(true);
  });

  test("text prompt (Copilot enterprise domain): waiting_input frame with placeholder, answered via resumePrompt", async () => {
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        const domain = await interaction.prompt({ type: "text", message: "GitHub Enterprise URL", placeholder: "company.ghe.com" });
        return { type: "oauth", access: `token-for:${domain || "github.com"}`, refresh: "r", expires: 9999999999000 };
      },
      refresh: async () => {
        throw new Error("not in test");
      },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    if (!result.ok) throw new Error(result.error);
    const frame = events.find((e) => e.phase === "waiting_input");
    expect(frame?.message).toBe("GitHub Enterprise URL");
    expect(frame?.placeholder).toBe("company.ghe.com");
    // Empty string input is valid (defaults to github.com).
    expect(resumePrompt(CODEX_PROVIDER_ID, "")).toBe(true);
    expect((await result.completion).ok).toBe(true);
    expect(state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)?.oauth?.credential?.access).toBe("token-for:github.com");
  });

  test("device_code frame: autoOpenUrl only for flows with deviceCodeAutoOpen in the registry", async () => {
    // autoOpenUrl is controlled by the flow registry (true for complete URIs, false for bare URIs).
    const KIMI_PROVIDER_ID = "f9622c8b-5037-4540-b875-3d301521367b";
    const kimiProvider = { ...state.settings.providers.find((p) => p.id === CODEX_PROVIDER_ID)!, id: KIMI_PROVIDER_ID, name: "Kimi Code" };
    setState({ ...state, settings: { ...state.settings, providers: [...state.settings.providers, kimiProvider] } } as any);
    const hangOnDeviceCode = async (interaction: any) => {
      interaction.notify({ type: "device_code", userCode: "ABCD-EFGH", verificationUri: "https://auth.example/device?user_code=ABCD-EFGH", intervalSeconds: 5, expiresInSeconds: 900 });
      await new Promise((_, reject) => interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled"))));
      throw new Error("unreachable");
    };
    try {
      overrideOAuthFlow("kimi-coding", { name: "Kimi", login: hangOnDeviceCode, refresh: async () => { throw new Error("not in test"); }, toAuth: async (cred) => ({ apiKey: cred.access }) });
      overrideOAuthFlow("openai-codex", { name: "Codex", login: hangOnDeviceCode, refresh: async () => { throw new Error("not in test"); }, toAuth: async (cred) => ({ apiKey: cred.access }) });
      const kimi = await startLogin(KIMI_PROVIDER_ID);
      if (!kimi.ok) throw new Error(kimi.error);
      cancelLogin(KIMI_PROVIDER_ID);
      const codex = await startLogin(CODEX_PROVIDER_ID);
      if (!codex.ok) throw new Error(codex.error);
      const kimiFrame = events.find((e) => e.providerId === KIMI_PROVIDER_ID && e.phase === "waiting_device_code");
      const codexFrame = events.find((e) => e.providerId === CODEX_PROVIDER_ID && e.phase === "waiting_device_code");
      expect(kimiFrame?.deviceCode?.autoOpenUrl).toBe("https://auth.example/device?user_code=ABCD-EFGH");
      // Bare URI flow still emits authUrl but with autoOpenUrl=false.
      expect(codexFrame?.deviceCode?.autoOpenUrl).toBeUndefined();
      expect(codexFrame?.deviceCode?.verificationUri).toBe("https://auth.example/device?user_code=ABCD-EFGH");
      cancelLogin(CODEX_PROVIDER_ID);
    } finally {
      clearOAuthFlowOverride("kimi-coding");
      clearOAuthFlowOverride("openai-codex");
    }
  });

  test("loginInProgress reflects attempt state and cancel finishes it", async () => {
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(false);
    // Inject a pending login that settles on abort (check signal.aborted first).
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        if (interaction.signal.aborted) throw new Error("Login cancelled");
        await new Promise((_, reject) => interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled"))));
        throw new Error("unreachable");
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const promise = startLogin(CODEX_PROVIDER_ID);
    // startLogin registers attempt synchronously so inProgress is immediately true.
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(true);
    cancelLogin(CODEX_PROVIDER_ID);
    await promise;
    expect(loginInProgress(CODEX_PROVIDER_ID)).toBe(false);
    expect(events.some((e) => e.phase === "cancelled")).toBe(true);
  });

  test("activeLoginEvents returns only in-progress attempts and clears on terminal state", async () => {
    // activeLoginEvents is a live projection of active attempts for SSE reconnect replay.
    expect(activeLoginEvents()).toEqual([]);
    overrideOAuthFlow("openai-codex", {
      name: "Test",
      login: async (interaction) => {
        interaction.notify({ type: "auth_url", url: "https://auth.example/x", instructions: "" });
        if (interaction.signal.aborted) throw new Error("Login cancelled");
        await new Promise((_, reject) => interaction.signal.addEventListener("abort", () => reject(new Error("Login cancelled"))));
        throw new Error("unreachable");
      },
      refresh: async () => { throw new Error("not in test"); },
      toAuth: async (cred) => ({ apiKey: cred.access }),
    });
    const result = await startLogin(CODEX_PROVIDER_ID);
    if (!result.ok) throw new Error(result.error);
    const frames = activeLoginEvents();
    expect(frames).toHaveLength(1);
    expect(frames[0].providerId).toBe(CODEX_PROVIDER_ID);
    expect(frames[0].phase).toBe("waiting_browser");
    cancelLogin(CODEX_PROVIDER_ID);
    await result.completion;
    expect(activeLoginEvents()).toEqual([]);
  });
});
