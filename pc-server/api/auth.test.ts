// api/auth.test.ts — Web access auth (P1 built-in Settings password) behavior lock
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { handleAuthQueryTokenRequest, handleAuthTokenRequest, handleSetWebPassword, handleWebAuthStatus, isWebAuthAuthorized, stripAuthSecrets, webAuthEnabled } from "./auth";
import { isSlowPasswordHash, legacyWebPasswordHash } from "../foundation/password-hash";
import { flushSaveState, setState, state } from "../persistence/json-store";
import type { State } from "../foundation/types";

// Test process has no --password/RIKKAHHUB_PASSWORD -> cliPassword=null, so only settings.webPasswordHash is active.
// Test process does not run loadState; seed minimal state (like sse-broadcast.test.ts) and reset password before each test.
const priorState = state;
beforeAll(() => setState({ settings: { webPasswordHash: undefined, webServerJwtEnabled: false } } as unknown as State));
afterAll(async () => {
  // handleSetWebPassword -> updateSettings -> saveState is fire-and-forget: drain in-flight writes
  // before resetting — resetting state to undefined first causes trailing writes to throw TypeError on state.appliedMigrations
  // (caused 1 unhandled error on Linux CI #22, masked locally by timing).
  await flushSaveState();
  setState(priorState);
});

function resetPassword() {
  state.settings = { ...state.settings, webPasswordHash: undefined, webServerJwtEnabled: false };
}

function postJson(path: string, body: unknown): Request {
  return new Request(`http://localhost/api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function tokenFor(password: string): Promise<string | null> {
  const res = await handleAuthTokenRequest(postJson("auth/token", { password }));
  if (res.status !== 200) return null;
  const body = (await res.json()) as { token: string };
  return body.token;
}

beforeEach(() => resetPassword());

describe("web auth toggle", () => {
  test("no password set -> disabled, all /api allowed", () => {
    expect(webAuthEnabled()).toBe(false);
    const req = new Request("http://localhost/api/conversations");
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(true);
  });

  test("password set in Settings -> enabled, /api without token rejected", async () => {
    const res = await handleSetWebPassword(postJson("settings/web-password", { newPassword: "s3cret" }));
    expect(res.status).toBe(200);
    expect(webAuthEnabled()).toBe(true);
    expect(state.settings.webServerJwtEnabled).toBe(true);
    expect(typeof state.settings.webPasswordHash).toBe("string");
    expect(isSlowPasswordHash(String(state.settings.webPasswordHash))).toBe(true);
    // Never stored in plaintext
    expect(state.settings.webPasswordHash).not.toContain("s3cret");

    const req = new Request("http://localhost/api/conversations");
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(false);
  });
});

describe("legacy password upgrade", () => {
  test("a successful login replaces an HMAC hash with scrypt", async () => {
    state.settings = { ...state.settings, webPasswordHash: legacyWebPasswordHash("pw"), webServerJwtEnabled: true };
    const token = await tokenFor("pw");
    expect(token).toBeTruthy();
    expect(isSlowPasswordHash(String(state.settings.webPasswordHash))).toBe(true);
    const req = new Request("http://localhost/api/conversations", { headers: { authorization: `Bearer ${token}` } });
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(true);
  });
});

describe("token issuance and verification", () => {
  test("correct password exchanges for token -> /api with token allowed", async () => {
    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "pw" }));
    const token = await tokenFor("pw");
    expect(token).toBeTruthy();
    const req = new Request("http://localhost/api/conversations", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(true);
    const sessionInUrl = new Request(`http://localhost/api/files/1?access_token=${token}`);
    expect(isWebAuthAuthorized(sessionInUrl, new URL(sessionInUrl.url))).toBe(false);
    const issued = await handleAuthQueryTokenRequest();
    const queryBody = await issued.json() as { queryToken: string; queryExpiresAt: number };
    expect(queryBody.queryExpiresAt - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);
    const q = new Request(`http://localhost/api/files/1?access_token=${queryBody.queryToken}`);
    expect(isWebAuthAuthorized(q, new URL(q.url))).toBe(true);
    const queryAsBearer = new Request("http://localhost/api/conversations", {
      headers: { authorization: `Bearer ${queryBody.queryToken}` },
    });
    expect(isWebAuthAuthorized(queryAsBearer, new URL(queryAsBearer.url))).toBe(false);
  });

  test("wrong password -> 401, no token issued", async () => {
    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "pw" }));
    expect(await tokenFor("wrong")).toBeNull();
  });
});

describe("settings endpoint auth (prevent unauthorized change/lockout)", () => {
  test("initial set (no password) allowed; changing without/wrong currentPassword rejected", async () => {
    // Initial set allowed
    expect((await handleSetWebPassword(postJson("settings/web-password", { newPassword: "a" }))).status).toBe(200);
    // Already set: missing currentPassword -> 401
    expect((await handleSetWebPassword(postJson("settings/web-password", { newPassword: "b" }))).status).toBe(401);
    // Already set: wrong currentPassword -> 401
    expect(
      (await handleSetWebPassword(postJson("settings/web-password", { currentPassword: "nope", newPassword: "b" }))).status,
    ).toBe(401);
    // Already set: correct currentPassword -> 200
    expect(
      (await handleSetWebPassword(postJson("settings/web-password", { currentPassword: "a", newPassword: "b" }))).status,
    ).toBe(200);
  });
});

describe("changing/clearing password invalidates old tokens", () => {
  test("after password change, old token is invalid and new password works", async () => {
    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "old" }));
    const oldToken = await tokenFor("old");
    expect(oldToken).toBeTruthy();
    // Change password
    await handleSetWebPassword(postJson("settings/web-password", { currentPassword: "old", newPassword: "new" }));
    const req = new Request("http://localhost/api/conversations", { headers: { authorization: `Bearer ${oldToken}` } });
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(false);
    expect(await tokenFor("new")).toBeTruthy();
  });

  test("clearing password (empty newPassword) -> restores open access", async () => {
    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "x" }));
    expect(webAuthEnabled()).toBe(true);
    const res = await handleSetWebPassword(postJson("settings/web-password", { currentPassword: "x", newPassword: "" }));
    expect(res.status).toBe(200);
    expect(webAuthEnabled()).toBe(false);
    expect(state.settings.webServerJwtEnabled).toBe(false);
    const req = new Request("http://localhost/api/conversations");
    expect(isWebAuthAuthorized(req, new URL(req.url))).toBe(true);
  });
});

describe("web-auth/status (sensitive boundary: never leak hash)", () => {
  test("returns booleans only; body contains neither hash nor plaintext", async () => {
    let body = (await (await handleWebAuthStatus()).json()) as Record<string, unknown>;
    expect(body).toEqual({ enabled: false, configured: false, lockedByDeployment: false });

    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "s3cret" }));
    const res = await handleWebAuthStatus();
    body = (await res.json()) as Record<string, unknown>;
    expect(body.enabled).toBe(true);
    expect(body.configured).toBe(true);
    // Status endpoint returns booleans only: no hash or plaintext in response text
    const text = JSON.stringify(body);
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain(String(state.settings.webPasswordHash));
  });

  test("stripAuthSecrets strips webPasswordHash (settings GET/SSE exposure rule)", async () => {
    await handleSetWebPassword(postJson("settings/web-password", { newPassword: "s3cret" }));
    // Original state.settings keeps hash (backup/persistence)...
    expect(typeof state.settings.webPasswordHash).toBe("string");
    // ...while the frontend copy strips it without mutating the original
    const sanitized = stripAuthSecrets(state.settings) as unknown as Record<string, unknown>;
    expect("webPasswordHash" in sanitized).toBe(false);
    expect(typeof state.settings.webPasswordHash).toBe("string"); // Original still intact
    expect(sanitized.webServerJwtEnabled).toBe(true); // Other fields untouched
  });

  test("stripAuthSecrets strips OAuth credentials into safe oauthStatus view (refresh token never sent)", () => {
    // Subscription providers (spec §3): oauth.credential holds long-lived refresh token (write-only).
    // Frontend only sees sign-in state/account/expiry, never the token itself.
    const settings = {
      providers: [
        {
          id: "p-codex",
          authMode: "oauth",
          oauth: {
            flow: "openai-codex",
            signedInAt: 1727000000000,
            credential: { type: "oauth", access: "acc-secret", refresh: "ref-secret", expires: 9999999999000, accountId: "acct_123" },
          },
        },
        { id: "p-plain", apiKey: "sk-x" }, // Row without oauth -> unchanged
      ],
    };
    const sanitized = stripAuthSecrets(settings) as any;
    const codex = sanitized.providers.find((p: any) => p.id === "p-codex");
    // OAuth credentials stripped and replaced with safe view
    expect(codex.oauth).toBeUndefined();
    expect(codex.oauthStatus).toEqual({
      signedIn: true,
      flow: "openai-codex",
      signedInAt: 1727000000000,
      expiresAt: 9999999999000,
      accountId: "acct_123",
      chatCapable: true,
    });
    // Access/refresh tokens never appear in response text
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain("acc-secret");
    expect(text).not.toContain("ref-secret");
    // Provider rows without oauth preserved verbatim
    expect(sanitized.providers.find((p: any) => p.id === "p-plain")).toEqual({ id: "p-plain", apiKey: "sk-x" });
    // Original object not mutated
    expect((settings.providers[0] as any).oauth.credential.refresh).toBe("ref-secret");
  });

  test("stripAuthSecrets preserves authMode for signed-out subscription providers", () => {
    // Preset subscription providers have authMode:"oauth" with no oauth row when signed out — stripping authMode
    // would hide the sign-in card and Subscription badge. Also emit a safe view when signed out
    // (signedIn:false + flow/chatCapable) so the card can show workspace-only/compliance notices before sign-in.
    // Preset UUID resolves flow; Claude subscription's chatCapable:false drives card notices and picker
    // filtering. Non-preset ids get empty flow and default to chat-capable.
    const settings = {
      providers: [
        { id: "p-kimi", authMode: "oauth", name: "Kimi Code" }, // No oauth row, non-preset UUID
        { id: "d4f86913-80d5-45e4-84ea-3e652ac63cda", authMode: "oauth", name: "Claude" }, // Claude subscription preset, signed out
        { id: "98d0557b-0700-41e5-b1d6-ee875a53ae5a", authMode: "oauth", name: "ChatGPT" }, // Codex preset, signed out
      ],
    };
    const sanitized = stripAuthSecrets(settings) as any;
    expect(sanitized.providers[0].authMode).toBe("oauth");
    expect(sanitized.providers[0].name).toBe("Kimi Code");
    expect(sanitized.providers[0].oauthStatus).toEqual({ signedIn: false, flow: "", chatCapable: true });
    expect(sanitized.providers[1].oauthStatus).toEqual({ signedIn: false, flow: "anthropic", chatCapable: false });
    expect(sanitized.providers[2].oauthStatus).toEqual({ signedIn: false, flow: "openai-codex", chatCapable: true });
  });

  test("stripAuthSecrets drops stale oauthStatus in state and recomputes from oauth", () => {
    // Legacy settings/provider POST persisted derived views from frontend. After sign-out strips oauth,
    // passing stale oauthStatus through would leave frontend stuck on signedIn:true.
    const settings = {
      providers: [
        { id: "p-kimi", authMode: "oauth", oauthStatus: { signedIn: true, flow: "kimi-coding", signedInAt: 1 } }, // Signed out with stale view
        {
          id: "p-codex",
          authMode: "oauth",
          oauthStatus: { signedIn: true, flow: "openai-codex", signedInAt: 1, accountId: "stale" }, // Stale legacy view
          oauth: { flow: "openai-codex", signedInAt: 2, credential: { type: "oauth", access: "a", refresh: "r", expires: 3 } },
        },
      ],
    };
    const sanitized = stripAuthSecrets(settings) as any;
    expect(sanitized.providers[0].oauthStatus).toEqual({ signedIn: false, flow: "", chatCapable: true });
    // When oauth is present, recompute from oauth so stale fields (accountId:"stale") never leak.
    expect(sanitized.providers[1].oauthStatus).toEqual({ signedIn: true, flow: "openai-codex", signedInAt: 2, expiresAt: 3, accountId: undefined, chatCapable: true });
  });
});
