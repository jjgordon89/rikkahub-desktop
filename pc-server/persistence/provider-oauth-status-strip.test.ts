// Regression test: normalizeState must strip persisted providers[].oauthStatus while preserving oauth/authMode.
import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";

const KIMI_ID = "f9622c8b-5037-4540-b875-3d301521367b";

describe("providers[].oauthStatus stripping", () => {
  test("strips stale oauthStatus while preserving authMode and oauth", () => {
    const state = normalizeState({
      settings: {
        providers: [
          {
            id: KIMI_ID,
            type: "claude",
            enabled: false,
            name: "Kimi Code",
            baseUrl: "https://api.kimi.com/coding",
            authMode: "oauth",
            oauthStatus: { signedIn: true, flow: "kimi-coding", signedInAt: 1 },
            models: [],
          },
          {
            id: "p-codex-signed-in",
            type: "openai",
            enabled: true,
            name: "ChatGPT",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            authMode: "oauth",
            oauthStatus: { signedIn: true, flow: "openai-codex", signedInAt: 1 },
            oauth: { flow: "openai-codex", signedInAt: 2, credential: { type: "oauth", access: "a", refresh: "r", expires: 3 } },
            models: [],
          },
        ],
      } as any,
    });
    const kimi = state.settings.providers.find((p) => p.id === KIMI_ID) as unknown as Record<string, unknown>;
    expect("oauthStatus" in kimi).toBe(false);
    expect(kimi.authMode).toBe("oauth");
    expect(kimi.oauth).toBeUndefined();
    const codex = state.settings.providers.find((p) => p.id === "p-codex-signed-in") as unknown as Record<string, unknown>;
    expect("oauthStatus" in codex).toBe(false);
    expect((codex.oauth as { credential: { refresh: string } }).credential.refresh).toBe("r");
  });

  test("restores preset subscription provider authMode to oauth without touching custom providers", () => {
    const state = normalizeState({
      settings: {
        providers: [
          { id: KIMI_ID, type: "claude", enabled: false, name: "Kimi Code", baseUrl: "https://api.kimi.com/coding", authMode: "apiKey", models: [] },
          { id: "custom-1", type: "openai", enabled: true, name: "Relay", baseUrl: "https://relay.example/v1", apiKey: "sk", models: [] },
        ],
      } as any,
    });
    expect(state.settings.providers.find((p) => p.id === KIMI_ID)?.authMode).toBe("oauth");
    expect(state.settings.providers.find((p) => p.id === "custom-1")?.authMode).toBeUndefined();
  });
});
