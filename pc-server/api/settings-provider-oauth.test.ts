// api/settings-provider-oauth.test.ts — authMode protection lock for subscription provider POST saves.
// Key invariants (plan §3):
//   1. Signed-in subscription provider (authMode=oauth): stale frontend draft authMode must not overwrite server truth;
//   2. Signed-out subscription provider (authMode=oauth): server truth still wins; frontend sending apiKey must not change mode;
//   3. apiKey provider: authMode follows body normally (user can switch modes);
//   4. Derived oauthStatus view sent back by frontend must not be persisted into state.
// (Legacy preset rows overwritten to apiKey are restored by normalizeState on load; see persistence
//  provider-oauth-status-strip.test.ts; there is no longer a restore endpoint.)

import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-provider-oauth-test-"));

import type { State } from "../foundation/types";
import { setState, state } from "../persistence/json-store";
import { handleSettingsRoutes } from "./handlers/settings";

const KIMI_ID = "f9622c8b-5037-4540-b875-3d301521367b";

async function postProvider(body: Record<string, unknown>): Promise<Response | null> {
  const url = new URL("http://127.0.0.1/api/settings/provider");
  const request = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return handleSettingsRoutes(request, url, "settings/provider");
}

function seedProvider(overrides: Record<string, unknown>): void {
  setState({
    settings: {
      dismissedProviderIds: [],
      providers: [
        {
          id: KIMI_ID,
          type: "claude",
          enabled: true,
          name: "Kimi Code",
          baseUrl: "https://api.kimi.com/coding",
          authMode: "oauth",
          oauth: { flow: "kimi-coding", credential: { type: "oauth", access: "a", refresh: "r", expires: 1 }, signedInAt: 1 },
          models: [],
          balanceOption: { enabled: false, apiPath: "", resultPath: "" },
          ...overrides,
        },
      ],
    },
  } as unknown as State);
}

describe("settings/provider POST: subscription provider authMode protection", () => {
  beforeEach(() => seedProvider({}));

  test("signed-in subscription provider: stale frontend authMode=apiKey must not overwrite server oauth", async () => {
    const res = await postProvider({ id: KIMI_ID, name: "Kimi Code", authMode: "apiKey" });
    expect(res?.status).toBe(200);
    const p = state.settings.providers.find((x) => x.id === KIMI_ID);
    // Server truth (oauth) wins; stale frontend value is discarded
    expect(p?.authMode).toBe("oauth");
    expect(p?.oauth?.credential?.refresh).toBe("r");
  });

  test("signed-out subscription provider (no oauth row): authMode=oauth still wins", async () => {
    seedProvider({ oauth: undefined });
    const res = await postProvider({ id: KIMI_ID, name: "Kimi Code", authMode: "apiKey" });
    expect(res?.status).toBe(200);
    const p = state.settings.providers.find((x) => x.id === KIMI_ID);
    expect(p?.authMode).toBe("oauth");
    expect(p?.oauth).toBeUndefined();
  });

  test("apiKey provider: authMode follows body normally", async () => {
    seedProvider({ authMode: "apiKey", oauth: undefined });
    const res = await postProvider({ id: KIMI_ID, name: "Kimi Code", authMode: "apiKey" });
    expect(res?.status).toBe(200);
    const p = state.settings.providers.find((x) => x.id === KIMI_ID);
    expect(p?.authMode).toBe("apiKey");
  });

  test("derived oauthStatus view from frontend must not persist into state (avoids stale signedIn:true after logout)", async () => {
    // Frontend draft has the stripAuthSecrets shape (with oauthStatus); sending the whole object back is normal.
    const res = await postProvider({
      id: KIMI_ID,
      name: "Kimi Code (renamed)",
      authMode: "oauth",
      oauthStatus: { signedIn: true, flow: "kimi-coding", signedInAt: 1 },
    });
    expect(res?.status).toBe(200);
    const p = state.settings.providers.find((x) => x.id === KIMI_ID) as Record<string, unknown> | undefined;
    expect(p?.name).toBe("Kimi Code (renamed)");
    expect("oauthStatus" in (p ?? {})).toBe(false);
    // Server credentials remain intact
    expect((p?.oauth as { credential?: { refresh?: string } } | undefined)?.credential?.refresh).toBe("r");
  });

  test("oauth/status endpoint: inProgress=false and event=null when no attempt is in progress", async () => {
    const url = new URL(`http://127.0.0.1/api/settings/provider/oauth/status?providerId=${KIMI_ID}`);
    const res = await handleSettingsRoutes(new Request(url), url, "settings/provider/oauth/status");
    expect(res?.status).toBe(200);
    expect(await res!.json()).toEqual({ inProgress: false, event: null });
  });
});
