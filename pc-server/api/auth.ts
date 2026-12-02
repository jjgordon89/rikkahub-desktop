// api/auth.ts — Web access authentication (Phase 5.2, for container/LAN deployments)
//
// Password sources (highest to lowest priority):
//   1. Deployer-injected: --password / RIKKAHUB_PASSWORD (plaintext kept in-process only).
//   2. Built-in settings (state.settings.webPasswordHash (HMAC-derived hash, never plaintext).
// When neither is set, webAuthEnabled()=false and /api/* is bypassed (local 127.0.0.1 + Origin whitelist).
// When enabled, all /api/* requests require a valid token (Authorization: Bearer or access_token query).
//
// Contract aligned with web-ui/app/services/api.ts:
//   POST /api/auth/token  body {password}  →  200 {token, expiresAt(epoch ms)} / 401 {error, code}
//   Any 401 on /api/* clears the frontend token and opens the password gate (rikkahub:web-auth-required).
//
// Token design: stateless HMAC-SHA256 (v1.<expiresMs>.<hmac hex>) with key derived from password.
// Survives restarts without server storage; changing/clearing password invalidates all old tokens.

import { createHmac, timingSafeEqual } from "node:crypto";
import { error, json, readJson } from "./request";
import { state } from "../persistence/json-store";
import { updateSettings } from "../app-config";
import { isLoopbackHostname } from "../foundation/port-binding";
import { OAUTH_FLOWS, oauthFlowFor } from "../model-providers/auth/flows";
import type { OAuthFlowId } from "../foundation/types";

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days; frontend localStorage expires by expiresAt
const TOKEN_PREFIX = "v1";

/** Derive HMAC-SHA256 hash from password using a fixed app salt. Stored in settings and used
 *  to derive token signing keys so changing the password invalidates all prior tokens. */
function deriveHash(password: string): string {
  return createHmac("sha256", "rikkahub-web-auth-v1").update(password).digest("hex");
}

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

/** Active derived hash used for token signing/verification; read live to support runtime changes. */
function activeHash(): string | null {
  if (cliPassword != null) return deriveHash(cliPassword);
  const stored = state.settings?.webPasswordHash;
  return typeof stored === "string" && stored ? stored : null;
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

function issueToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const payload = `${TOKEN_PREFIX}.${expiresAt}`;
  return { token: `${payload}.${signPayload(payload)}`, expiresAt };
}

function verifyToken(token: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return false;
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

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
  } catch {
    return false;
  }
}

/** Verify a plaintext password against the active password (argv/env or settings). */
function passwordMatches(given: string): boolean {
  const active = activeHash();
  if (active == null) return false;
  return safeEqualHex(deriveHash(given), active);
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
  return json(issueToken());
}

/** Auth check for /api/* requests. Always true when disabled; exempts auth/token itself. */
export function isWebAuthAuthorized(request: Request, url: URL): boolean {
  if (!webAuthEnabled()) return true;
  if (url.pathname === "/api/auth/token") return true;
  // Topic 9 MCP OAuth: callback comes from external browser redirect without app token;
  // only consumes one-time server-verified state + auth code and exposes no user data.
  if (url.pathname === "/api/mcp/oauth/callback") return true;
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ") && verifyToken(authHeader.slice(7).trim())) return true;
  const queryToken = url.searchParams.get("access_token");
  if (queryToken && verifyToken(queryToken)) return true;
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
    webPasswordHash: trimmed === "" ? undefined : deriveHash(trimmed),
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

/**
 * Fail closed when the listen address is reachable beyond loopback and no web
 * access password is configured. Desktop defaults (127.0.0.1 / localhost) stay
 * open; Docker / `--host 0.0.0.0` / LAN binds require `--password`,
 * `RIKKAHUB_PASSWORD`, or a Settings web password before startup continues.
 */
export function assertExposedBindRequiresAuth(bindHostname: string): void {
  if (isLoopbackHostname(bindHostname) || webAuthEnabled()) return;
  throw new Error(
    "Server is bound to " + bindHostname + " with no access password: refusing to start. " +
    "Any device on the network could read conversations and API keys. " +
    "Set a password in Settings -> Data Management -> Web Server, or pass --password <password> / RIKKAHUB_PASSWORD, " +
    "or bind to 127.0.0.1 (desktop default).",
  );
}
