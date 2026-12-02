// api/auth.ts — Web access authentication (Phase 5.2, for container/LAN deployments)
//
// Password sources (highest to lowest priority):
//   1. Deployer-injected: --password / RIKKAHUB_PASSWORD (plaintext kept in-process only).
//   2. Built-in settings (state.settings.webPasswordHash, scrypt; legacy HMAC still verifies once).
// When neither is set, webAuthEnabled()=false and /api/* is bypassed (local 127.0.0.1 + Origin whitelist).
// When enabled, all /api/* requests require a valid token (Authorization: Bearer or access_token query).
//
// Contract aligned with web-ui/app/services/api.ts:
//   POST /api/auth/token  body {password}  →  200 {token, expiresAt, queryToken, queryExpiresAt} / 401 {error, code}
//   POST /api/auth/query-token  Bearer session token  →  200 {queryToken, queryExpiresAt}
//   Any 401 on /api/* clears the frontend token and opens the password gate (rikkahub:web-auth-required).
//
// Token design: stateless HMAC-SHA256 with a key derived from the stored password hash.
//   v1.<expiresMs>.<hmac>   session token, 30 days, Authorization: Bearer only
//   v1q.<expiresMs>.<hmac>  query token, 15 minutes, access_token query only
// A session token in a URL is rejected. Changing or upgrading the hash invalidates both.

import { createHmac, timingSafeEqual } from "node:crypto";
import { hashDeploymentPassword, hashPassword, isSlowPasswordHash, verifyPassword } from "../foundation/password-hash";
import { error, json, readJson } from "./request";
import { state } from "../persistence/json-store";
import { updateSettings } from "../app-config";
import { isLoopbackHostname } from "../foundation/port-binding";
import { OAUTH_FLOWS, oauthFlowFor } from "../model-providers/auth/flows";
import type { OAuthFlowId } from "../foundation/types";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days; frontend localStorage expires by expiresAt
const QUERY_TTL_MS = 15 * 60 * 1000; // URLs, downloads, and WebSockets
const SESSION_PREFIX = "v1";
const QUERY_PREFIX = "v1q";

function resolveCliPassword(): string | null {
  const eqArg = Bun.argv.find((arg) => arg.startsWith("--password="));
  if (eqArg) return eqArg.slice("--password=".length) || null;
  const flagIndex = Bun.argv.findIndex((arg) => arg === "--password");
  if (flagIndex >= 0 && Bun.argv[flagIndex + 1]) return Bun.argv[flagIndex + 1];
  return process.env.RIKKAHUB_PASSWORD || null;
}

// Deployer-injected plaintext password (argv/env), parsed once at module load.
// Takes precedence over settings password and locks the settings UI to read-only.
const cliPassword = resolveCliPassword();
const cliPasswordHash = cliPassword != null ? hashDeploymentPassword(cliPassword) : null;

function storedSettingsHash(): string | null {
  const stored = state.settings?.webPasswordHash;
  return typeof stored === "string" && stored ? stored : null;
}

/** Active hash used for token signing. Deployment passwords are hashed once per process. */
function activeHash(): string | null {
  if (cliPasswordHash != null) return cliPasswordHash;
  return storedSettingsHash();
}

/** Replace a fast legacy hash with scrypt after a successful password check. */
function upgradeLegacySettingsPassword(password: string): void {
  if (cliPassword != null) return;
  const stored = storedSettingsHash();
  if (!stored || isSlowPasswordHash(stored)) return;
  updateSettings({
    ...state.settings,
    webPasswordHash: hashPassword(password),
  });
}

export function webAuthEnabled(): boolean {
  return activeHash() != null;
}

function signingKey(): Buffer {
  // Derive signing key from activeHash so the stored settings hash is never exposed.
  return createHmac("sha256", "rikkahub-web-token-v1").update(activeHash() ?? "").digest();
}

function signPayload(payload: string): string {
  return createHmac("sha256", signingKey()).update(payload).digest("hex");
}

function issueToken(prefix: string, ttlMs: number): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + ttlMs;
  const payload = `${prefix}.${expiresAt}`;
  return { token: `${payload}.${signPayload(payload)}`, expiresAt };
}

function verifyToken(token: string, prefix: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return false;
  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) return false;
  const expected = signPayload(`${parts[0]}.${parts[1]}`);
  const given = parts[2];
  if (given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
  } catch {
    return false;
  }
}

// Brute-force throttle: reject (429) after 5 failures within a sliding 60s window.
// Global rather than per-IP since remote address is unreliable behind proxies/containers.
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_WINDOW = 5;
let failureWindowStart = 0;
let failureCount = 0;

function registerFailure(): void {
  const now = Date.now();
  if (now - failureWindowStart > FAILURE_WINDOW_MS) {
    failureWindowStart = now;
    failureCount = 0;
  }
  failureCount += 1;
}

function throttled(): boolean {
  return Date.now() - failureWindowStart <= FAILURE_WINDOW_MS && failureCount >= MAX_FAILURES_PER_WINDOW;
}

function constantDelay(): Promise<void> {
  // Constant delay to equalize timing between valid/invalid passwords and slow brute-force attempts.
  return new Promise((resolve) => setTimeout(resolve, 250));
}

/** Verify a plaintext password against the active password (argv/env or settings). */
function passwordMatches(given: string): boolean {
  const active = activeHash();
  if (active == null) return false;
  return verifyPassword(given, active);
}

/** POST /api/auth/token handler. Responds even when auth is disabled so the frontend can probe. */
export async function handleAuthTokenRequest(request: Request): Promise<Response> {
  if (!webAuthEnabled()) {
    return error("Web authentication is not enabled on this server", 400);
  }
  if (throttled()) {
    return error("Too many failed attempts, try again later", 429);
  }
  const body = await readJson<{ password?: unknown }>(request);
  const given = typeof body.password === "string" ? body.password : "";
  if (!given || !passwordMatches(given)) {
    registerFailure();
    await constantDelay();
    return error("Invalid password", 401);
  }
  upgradeLegacySettingsPassword(given);
  const session = issueToken(SESSION_PREFIX, SESSION_TTL_MS);
  const query = issueToken(QUERY_PREFIX, QUERY_TTL_MS);
  return json({
    token: session.token,
    expiresAt: session.expiresAt,
    queryToken: query.token,
    queryExpiresAt: query.expiresAt,
  });
}

/** POST /api/auth/query-token. Caller has already presented a valid session bearer token. */
export function handleAuthQueryTokenRequest(): Response {
  if (!webAuthEnabled()) {
    return error("Web authentication is not enabled on this server", 400);
  }
  const query = issueToken(QUERY_PREFIX, QUERY_TTL_MS);
  return json({ queryToken: query.token, queryExpiresAt: query.expiresAt });
}

/** Auth check for /api/* requests. Always true when disabled; exempts auth/token itself. */
export function isWebAuthAuthorized(request: Request, url: URL): boolean {
  if (!webAuthEnabled()) return true;
  if (url.pathname === "/api/auth/token") return true;
  // Topic 9 MCP OAuth: callback comes from external browser redirect without app token;
  // only consumes one-time server-verified state + auth code and exposes no user data.
  if (url.pathname === "/api/mcp/oauth/callback") return true;
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ") && verifyToken(authHeader.slice(7).trim(), SESSION_PREFIX)) return true;
  const queryToken = url.searchParams.get("access_token");
  if (queryToken && verifyToken(queryToken, QUERY_PREFIX)) return true;
  return false;
}

// —— Built-in settings password (P1) ——
// Allows container/remote users to set, change, or clear the password in Settings at runtime.

/** Whether a settings password is configured (boolean only; hash is never sent to frontend). */
export function webPasswordConfigured(): boolean {
  return activeHash() != null;
}

/** Strip auth secrets before sending settings to frontend (GET/SSE): removes webPasswordHash
 *  and replaces oauth.credential with a safe oauthStatus view (never exposing refresh tokens).
 *  state.json and backups read raw state.settings directly. */
export function stripAuthSecrets<T>(settings: T): T {
  if (settings == null || typeof settings !== "object") return settings;
  const copy = { ...(settings as Record<string, unknown>) };
  delete copy.webPasswordHash;
  if (Array.isArray(copy.providers)) {
    copy.providers = copy.providers.map((p: any) => {
      if (!p || typeof p !== "object") return p;
      // Always recompute oauthStatus rather than trusting any stored copy from legacy POSTs.
      const { oauth, oauthStatus: _persisted, ...rest } = p;
      // Subscription providers (authMode:"oauth"): never expose credentials; always emit oauthStatus
      // (signedIn:false when logged out) so UI can show capability/compliance notices.
      if (oauth == null) {
        if (p.authMode !== "oauth") return rest;
        const flow = oauthFlowFor(p);
        return {
          ...rest,
          oauthStatus: {
            signedIn: false,
            flow: flow?.id ?? "",
            chatCapable: flow?.chatCapable !== false,
          },
        };
      }
      const credential = (oauth?.credential ?? {}) as Record<string, unknown>;
      return {
        ...rest,
        oauthStatus: {
          signedIn: true,
          flow: oauth.flow,
          signedInAt: oauth.signedInAt,
          expiresAt: typeof credential.expires === "number" ? credential.expires : undefined,
          accountId: typeof credential.accountId === "string" ? credential.accountId : undefined,
          chatCapable: OAUTH_FLOWS[oauth.flow as OAuthFlowId]?.chatCapable !== false,
        },
      };
    });
  }
  return copy as T;
}

/** Whether the password is locked by deployer config (argv/env), making Settings read-only. */
export function webPasswordLockedByDeployment(): boolean {
  return cliPassword != null;
}

/**
 * POST /api/settings/web-password handler. body: { currentPassword?, newPassword }.
 * Empty newPassword clears the password. Rejects if locked by deployer; requires
 * currentPassword when a password is already set. Changing/clearing invalidates old tokens.
 */
export async function handleSetWebPassword(request: Request): Promise<Response> {
  if (webPasswordLockedByDeployment()) {
    return error("Access password is managed by deployment config (--password / RIKKAHUB_PASSWORD); modify it there", 400);
  }
  const body = await readJson<{ currentPassword?: unknown; newPassword?: unknown }>(request).catch(
    () => ({}) as { currentPassword?: unknown; newPassword?: unknown },
  );
  const newPassword = typeof body.newPassword === "string" ? body.newPassword : null;
  if (newPassword === null) return error("Missing newPassword field", 400);

  if (webPasswordConfigured()) {
    // Password already set: verify current password using the shared login throttle.
    if (throttled()) return error("Too many failed attempts, try again later", 429);
    const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
    if (!current || !passwordMatches(current)) {
      registerFailure();
      await constantDelay();
      return error("Current password is incorrect", 401);
    }
  }

  const trimmed = newPassword.trim();
  updateSettings({
    ...state.settings,
    webPasswordHash: trimmed === "" ? undefined : hashPassword(trimmed),
    // Keep legacy webServerJwtEnabled display flag in sync with password presence.
    webServerJwtEnabled: trimmed !== "" || cliPassword != null,
  });
  return json({ status: "ok", configured: trimmed !== "" });
}

/** GET /api/web-auth/status handler: returns booleans only (never the hash) for banners and settings UI. */
export function handleWebAuthStatus(): Response {
  return json({
    enabled: webAuthEnabled(),
    configured: webPasswordConfigured(),
    lockedByDeployment: webPasswordLockedByDeployment(),
  });
}

/** Startup warning when bound to a non-loopback address without an access password. */
export function warnIfExposedWithoutAuth(bindHostname: string): void {
  if (isLoopbackHostname(bindHostname) || webAuthEnabled()) return;
  console.warn(
    "[security] Server is bound to " + bindHostname + " with no access password: any device on the network can read all conversations and API keys. " +
    "Set a password in Settings -> Data Management -> Web Server, or pass --password <password> / RIKKAHUB_PASSWORD.",
  );
}
