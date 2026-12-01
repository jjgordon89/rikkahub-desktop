// tools/mcp-oauth.ts — MCP OAuth 2.1 client & coordinator (aligned with Android McpOAuthClient/McpOAuthCoordinator)
// Implements MCP auth spec: RFC 9728 protected resource metadata, RFC 8414/OIDC auth server metadata,
// RFC 7591 dynamic client registration (DCR), PKCE (S256) auth code flow, RFC 8707 Resource Indicators, token refresh.
// Tokens persist in server.commonOptions.oauth with fields matching Android McpOAuthState.
// Difference from Android: callback uses localhost HTTP loopback (RFC 8252) instead of custom scheme.

import { createHash, randomBytes } from "node:crypto";

import { isRecord } from "../foundation/utils";
import { state } from "../persistence/json-store";
import { updateSettings } from "../app-config";
import type { JsonValue } from "../foundation/types";

const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_TIMEOUT_MS = 30_000;
const TOKEN_REFRESH_LEEWAY_MS = 60_000;
const PENDING_AUTH_TTL_MS = 5 * 60_000;

/** Persisted shape matching Android McpOAuthState (all optional; absent = unauthorized). */
export interface McpOAuthStateRecord {
  enabled?: boolean;
  clientId?: string | null;
  clientSecret?: string | null;
  /** A4: redirect URI recorded at DCR time (only written on our own DCR / successful auth).
   *  Triggers automatic re-registration if port changes (see startMcpOAuth).
   *  Not written for pre-configured clientIds. Ignored by Android (ignoreUnknownKeys). */
  
  redirectUri?: string | null;
  authorizationEndpoint?: string | null;
  tokenEndpoint?: string | null;
  registrationEndpoint?: string | null;
  scope?: string | null;
  accessToken?: string | null;
  refreshToken?: string | null;
  expiresAt?: number;
}

interface ProtectedResourceMetadata {
  resource?: string;
  authorization_servers?: string[];
  scopes_supported?: string[];
}

interface AuthorizationServerMetadata {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  registration_endpoint?: string;
  scopes_supported?: string[];
}

interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

interface PendingAuthorization {
  serverId: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string | null;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  authorizationEndpoint: string;
  scope: string | null;
  resource: string;
  createdAt: number;
}

/** Pending authorizations keyed by state; deleted on callback (single-use state). */
const pendingAuthorizations = new Map<string, PendingAuthorization>();
/** Serialize token refreshes per serverId to avoid concurrent refresh token consumption. */
const refreshChains = new Map<string, Promise<void>>();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function base64Url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

/** Normalize canonical resource URI (RFC 8707 + MCP spec): lowercase scheme/host, strip fragment,
 *  strip trailing slash on root path (URL constructor adds one, but resource servers omit it). */

export function canonicalResource(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    url.hash = "";
    if (url.pathname === "/" && !url.search) return url.toString().replace(/\/$/, "");
    return url.toString();
  } catch {
    return serverUrl;
  }
}

/** Server origin (scheme://host[:port]), used as fallback issuer when PRM is absent. */
export function serverOriginOf(serverUrl: string): string | null {
  try {
    const url = new URL(serverUrl);
    return url.origin;
  } catch {
    return null;
  }
}

function originOf(url: URL): string {
  return url.origin;
}

async function fetchWithTimeout(input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, DISCOVERY_TIMEOUT_MS);
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}: ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

// ---------------------------------------------------------------------------
// Metadata discovery (same order as Android McpOAuthClient: 401 probe -> well-known)
// ---------------------------------------------------------------------------

/** Probe MCP server and extract resource_metadata from 401 WWW-Authenticate header. */
async function probeResourceMetadataUrl(serverUrl: string): Promise<string | null> {
  try {
    const response = await fetchWithTimeout(
      serverUrl,
      { headers: { Accept: "application/json, text/event-stream" } },
      DISCOVERY_TIMEOUT_MS,
    );
    // Only inspect headers; cancel body immediately (may be a long SSE stream).
    try { await response.body?.cancel(); } catch { /* ignore */ }
    if (response.status !== 401) return null;
    const header = response.headers.get("WWW-Authenticate") ?? "";
    return /resource_metadata="([^"]+)"/.exec(header)?.[1] ?? null;
  } catch {
    return null;
  }
}

function wellKnownPrmUrls(serverUrl: string): string[] {
  let url: URL;
  try {
    url = new URL(serverUrl);
  } catch {
    return [];
  }
  const origin = originOf(url);
  const path = url.pathname.replace(/\/+$/, "");
  const urls: string[] = [];
  if (path && path !== "/") urls.push(`${origin}/.well-known/oauth-protected-resource${path}`);
  urls.push(`${origin}/.well-known/oauth-protected-resource`);
  return [...new Set(urls)];
}

function wellKnownAsUrls(issuer: string): string[] {
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return [];
  }
  const origin = originOf(url);
  const path = url.pathname.replace(/\/+$/, "");
  const urls: string[] = [];
  if (path && path !== "/") {
    urls.push(`${origin}/.well-known/oauth-authorization-server${path}`);
    urls.push(`${origin}/.well-known/openid-configuration${path}`);
    urls.push(`${origin}${path}/.well-known/openid-configuration`);
  }
  urls.push(`${origin}/.well-known/oauth-authorization-server`);
  urls.push(`${origin}/.well-known/openid-configuration`);
  return [...new Set(urls)];
}

async function discoverProtectedResource(serverUrl: string): Promise<ProtectedResourceMetadata> {
  const candidates: string[] = [];
  const probed = await probeResourceMetadataUrl(serverUrl);
  if (probed) candidates.push(probed);
  candidates.push(...wellKnownPrmUrls(serverUrl));
  for (const url of [...new Set(candidates)]) {
    try {
      const meta = await getJson<ProtectedResourceMetadata>(url);
      if (Array.isArray(meta.authorization_servers) && meta.authorization_servers.length > 0) return meta;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error("Could not discover protected resource metadata — this MCP server may not support OAuth");
}

async function discoverAuthorizationServer(issuer: string): Promise<AuthorizationServerMetadata> {
  for (const url of wellKnownAsUrls(issuer)) {
    try {
      const meta = await getJson<AuthorizationServerMetadata>(url);
      if (meta.authorization_endpoint && meta.token_endpoint) return meta;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(`Could not discover authorization server metadata: ${issuer}`);
}

/** Dynamic client registration (RFC 7591); public clients typically have no secret. */
async function registerClient(
  registrationEndpoint: string,
  clientName: string,
  redirectUri: string,
  scope: string | null,
): Promise<{ clientId: string; clientSecret: string | null }> {
  const response = await fetchWithTimeout(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: clientName || "RikkaHub",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(scope ? { scope } : {}),
    }),
  }, TOKEN_TIMEOUT_MS);
  const text = await response.text();
  if (!response.ok) throw new Error(`Dynamic client registration failed HTTP ${response.status}: ${text.slice(0, 300)}`);
  const raw = JSON.parse(text) as { client_id?: string; client_secret?: string };
  if (!raw.client_id) throw new Error("Dynamic client registration response missing client_id");
  return { clientId: raw.client_id, clientSecret: raw.client_secret ?? null };
}

async function postToken(tokenEndpoint: string, form: Record<string, string>): Promise<TokenResponse> {
  const response = await fetchWithTimeout(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  }, TOKEN_TIMEOUT_MS);
  const text = await response.text();
  if (!response.ok) throw new Error(`Token request failed HTTP ${response.status}: ${text.slice(0, 300)}`);
  const raw = JSON.parse(text) as TokenResponse;
  if (!raw.access_token) throw new Error("Token response missing access_token");
  return raw;
}

function computeExpiry(expiresIn: number | undefined): number {
  return expiresIn && expiresIn > 0 ? Date.now() + expiresIn * 1000 : 0;
}

// ---------------------------------------------------------------------------
// settings read/write (oauth state stored at server.commonOptions.oauth)
// ---------------------------------------------------------------------------

function findServer(serverId: string): Record<string, JsonValue> | null {
  return (state.settings.mcpServers as Array<Record<string, JsonValue>>)
    .find((item) => String(item.id ?? "") === serverId) ?? null;
}

export function oauthStateOf(server: Record<string, JsonValue>): McpOAuthStateRecord | null {
  const common = isRecord(server.commonOptions) ? server.commonOptions : {};
  return isRecord(common.oauth) ? (common.oauth as McpOAuthStateRecord) : null;
}

/** Persist oauth state for a server. Mutates commonOptions in place to preserve server object
 *  reference (settings stale-write guard checks reference equality via includes(server)). */

function persistOauth(serverId: string, oauth: McpOAuthStateRecord | null): void {
  refreshFailureAt.delete(serverId); // re-auth or clear resets cooldown immediately
  const server = findServer(serverId);
  if (!server) return;
  const common = isRecord(server.commonOptions) ? server.commonOptions : {};
  server.commonOptions = { ...common, oauth: oauth as unknown as JsonValue };
  updateSettings({ ...state.settings, mcpServers: [...(state.settings.mcpServers as JsonValue[])] });
}

// ---------------------------------------------------------------------------
// Authorization flow
// ---------------------------------------------------------------------------

function sweepExpiredPending(): void {
  const now = Date.now();
  for (const [key, pending] of pendingAuthorizations) {
    if (now - pending.createdAt > PENDING_AUTH_TTL_MS) pendingAuthorizations.delete(key);
  }
}

/** Start OAuth: discover metadata -> DCR (if needed) -> generate PKCE/state -> return browser auth URL.
 *  Intermediate state (endpoints/clientId) is persisted first; tokens are persisted on callback. */
/** A4: port-drift guard. DCR pins redirect_uris to localhost:<port>; if port changed,
 *  re-register when DCR is supported, or error if not. Missing existing.redirectUri
 *  (pre-configured clientId or legacy state) keeps existing config.
 *  Equivalent loopback spellings (localhost vs 127.0.0.1) do not count as drift. */



export function redirectUriDriftAction(
  existing: McpOAuthStateRecord | null,
  currentRedirectUri: string,
  hasRegistrationEndpoint: boolean,
): "keep" | "reregister" | "fail" {
  const clientId = existing?.clientId ?? null;
  const registered = existing?.redirectUri ?? null;
  if (!clientId || !registered || isSameLoopbackCallback(registered, currentRedirectUri)) return "keep";
  return hasRegistrationEndpoint ? "reregister" : "fail";
}

/** Whether two callback URLs reach the same endpoint: identical, or differing only in
 *  localhost vs 127.0.0.1 (same scheme, port, path, query). Excludes [::1] since IPv6
 *  loopback may be unavailable on IPv4-only hosts. */

export function isSameLoopbackCallback(a: string, b: string): boolean {
  if (a === b) return true;
  let left: URL;
  let right: URL;
  try {
    left = new URL(a);
    right = new URL(b);
  } catch {
    return false; // treat invalid URLs as drifted
  }
  const interchangeable = (host: string) => host === "localhost" || host === "127.0.0.1";
  return interchangeable(left.hostname) && interchangeable(right.hostname)
    && left.protocol === right.protocol && left.port === right.port
    && left.pathname === right.pathname && left.search === right.search;
}

export async function startMcpOAuth(serverId: string, redirectUri: string): Promise<{ authorizationUrl: string }> {
  sweepExpiredPending();
  const server = findServer(serverId);
  if (!server) throw new Error("MCP server not found");
  const serverUrl = String(server.url ?? "").trim();
  if (!/^https?:\/\//i.test(serverUrl)) throw new Error("MCP server URL is empty or invalid; cannot authorize");
  const common = isRecord(server.commonOptions) ? server.commonOptions : {};
  const serverName = String(common.name ?? "MCP Server");
  const existing = oauthStateOf(server);

  // PRM fallback (APP 4ba5d79f): some servers (e.g. Zomato) omit RFC 9728 metadata;
  // fall back to server origin as issuer.
  const protectedResource = await discoverProtectedResource(serverUrl).catch((err: unknown) => {
    console.info("[mcp-oauth] PRM discovery failed, falling back to server origin:", err instanceof Error ? err.message : err);
    return null;
  });
  const issuer = protectedResource?.authorization_servers?.[0] ?? serverOriginOf(serverUrl);
  if (!issuer) throw new Error("Could not determine authorization server");
  const metadata = await discoverAuthorizationServer(issuer);
  const authorizationEndpoint = metadata.authorization_endpoint!;
  const tokenEndpoint = metadata.token_endpoint!;
  const scope = existing?.scope
    ?? protectedResource?.scopes_supported?.join(" ")
    ?? metadata.scopes_supported?.join(" ")
    ?? null;

  let clientId = existing?.clientId ?? null;
  let clientSecret = existing?.clientSecret ?? null;
  const registeredRedirectUri = existing?.redirectUri ?? null;
  const drift = redirectUriDriftAction(existing, redirectUri, Boolean(metadata.registration_endpoint));
  if (drift === "fail") {
    throw new Error(
      `Callback URL changed (registered: ${registeredRedirectUri}, current: ${redirectUri}), `
        + "and the authorization server does not support dynamic registration. Clear authorization and retry, or restore the original port.",
    );
  }
  if (drift === "reregister") {
    clientId = null;
    clientSecret = null;
  }
  // Reuse the exact registered redirectUri when keeping an existing clientId
  // (auth server requires exact string match).
  const callbackUri = clientId && registeredRedirectUri ? registeredRedirectUri : redirectUri;
  let registeredNow = false;
  if (!clientId) {
    if (!metadata.registration_endpoint) throw new Error("Authorization server does not support dynamic registration and no client_id is configured");
    const registration = await registerClient(metadata.registration_endpoint, serverName, redirectUri, scope);
    clientId = registration.clientId;
    clientSecret = registration.clientSecret;
    registeredNow = true;
  }

  const pkce = generatePkce();
  const stateParam = base64Url(randomBytes(16));
  const resource = canonicalResource(serverUrl);
  persistOauth(serverId, {
    ...(existing ?? {}),
    enabled: true,
    clientId,
    clientSecret,
    // Only assert redirectUri on fresh registration; preserve existing record otherwise.
    redirectUri: registeredNow ? redirectUri : registeredRedirectUri,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: metadata.registration_endpoint ?? null,
    scope,
  });
  pendingAuthorizations.set(stateParam, {
    serverId,
    codeVerifier: pkce.verifier,
    redirectUri: callbackUri,
    clientId,
    clientSecret,
    tokenEndpoint,
    registrationEndpoint: metadata.registration_endpoint ?? null,
    authorizationEndpoint,
    scope,
    resource,
    createdAt: Date.now(),
  });

  const authUrl = new URL(authorizationEndpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", callbackUri);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", stateParam);
  authUrl.searchParams.set("resource", resource);
  if (scope) authUrl.searchParams.set("scope", scope);
  return { authorizationUrl: authUrl.toString() };
}

/** Browser callback: validate state -> exchange code for token -> persist. Returns result for callback page. */
export async function completeMcpOAuth(params: {
  code?: string | null;
  state?: string | null;
  error?: string | null;
  errorDescription?: string | null;
}): Promise<{ ok: boolean; message: string; serverName?: string }> {
  sweepExpiredPending();
  const stateParam = params.state ?? "";
  const pending = stateParam ? pendingAuthorizations.get(stateParam) : undefined;
  if (!pending) return { ok: false, message: "Authorization session not found or expired. Please restart authorization from the app." };
  pendingAuthorizations.delete(stateParam);
  const server = findServer(pending.serverId);
  const serverName = server && isRecord(server.commonOptions) ? String(server.commonOptions.name ?? "MCP Server") : "MCP Server";
  if (params.error) {
    return { ok: false, message: `Authorization failed: ${params.error}${params.errorDescription ? ` (${params.errorDescription})` : ""}`, serverName };
  }
  if (!params.code) return { ok: false, message: "Authorization failed: no authorization code returned", serverName };
  if (!server) return { ok: false, message: "MCP server was deleted; cannot save authorization result", serverName };

  const token = await postToken(pending.tokenEndpoint, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: pending.redirectUri,
    client_id: pending.clientId,
    code_verifier: pending.codeVerifier,
    resource: pending.resource,
    ...(pending.clientSecret ? { client_secret: pending.clientSecret } : {}),
  });
  persistOauth(pending.serverId, {
    enabled: true,
    clientId: pending.clientId,
    clientSecret: pending.clientSecret,
    // A4: successful auth proves this redirectUri matches clientId — persist for drift detection.
    //
    redirectUri: pending.redirectUri,
    authorizationEndpoint: pending.authorizationEndpoint,
    tokenEndpoint: pending.tokenEndpoint,
    registrationEndpoint: pending.registrationEndpoint,
    scope: token.scope ?? pending.scope,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? null,
    expiresAt: computeExpiry(token.expires_in),
  });
  return { ok: true, message: "Authorization succeeded; token saved.", serverName };
}

/** Clear authorization (matching Android clearAuthorization): set oauth to null. */
export function clearMcpOAuth(serverId: string): void {
  const server = findServer(serverId);
  if (!server) throw new Error("MCP server not found");
  persistOauth(serverId, null);
}

// ---------------------------------------------------------------------------
// Token refresh (matching Android ensureFreshToken: serialized per serverId, re-reads config after lock)
// ---------------------------------------------------------------------------

function tokenNeedsRefresh(oauth: McpOAuthStateRecord): boolean {
  if (oauth.enabled !== true || !oauth.refreshToken) return false;
  const expiresAt = typeof oauth.expiresAt === "number" ? oauth.expiresAt : 0;
  const expired = expiresAt > 0 && Date.now() >= expiresAt - TOKEN_REFRESH_LEEWAY_MS;
  return !oauth.accessToken || expired;
}

// D13: refresh failure cooldown avoids blocking every tool call on dead token endpoints;
// cleared on successful refresh or re-authorization (persistOauth).
const REFRESH_FAILURE_COOLDOWN_MS = 60_000;
const refreshFailureAt = new Map<string, number>();

async function refreshServerToken(serverId: string): Promise<void> {
  // Re-read latest config after acquiring lock (may have been refreshed while queued).
  const server = findServer(serverId);
  if (!server) return;
  const oauth = oauthStateOf(server);
  if (!oauth || !tokenNeedsRefresh(oauth)) return;
  if (!oauth.tokenEndpoint || !oauth.clientId) return;
  try {
    const token = await postToken(oauth.tokenEndpoint, {
      grant_type: "refresh_token",
      refresh_token: oauth.refreshToken!,
      client_id: oauth.clientId,
      resource: canonicalResource(String(server.url ?? "")),
      ...(oauth.clientSecret ? { client_secret: oauth.clientSecret } : {}),
      ...(oauth.scope ? { scope: oauth.scope } : {}),
    });
    persistOauth(serverId, {
      ...oauth,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? oauth.refreshToken,
      expiresAt: computeExpiry(token.expires_in),
      scope: token.scope ?? oauth.scope,
    });
    refreshFailureAt.delete(serverId);
  } catch (err) {
    refreshFailureAt.set(serverId, Date.now());
    // Refresh failure is non-fatal: keep old token and let 401 surface to the user.
    console.warn(`[mcp-oauth] Token refresh failed (server ${serverId}):`, err instanceof Error ? err.message : err);
  }
}

/** Refresh and persist token if OAuth is enabled and token is expiring/missing. Serialized per serverId. */
export async function ensureFreshMcpToken(server: Record<string, JsonValue>): Promise<Record<string, JsonValue>> {
  const serverId = String(server.id ?? "");
  const oauth = oauthStateOf(server);
  if (!serverId || !oauth || !tokenNeedsRefresh(oauth)) return server;
  const failedAt = refreshFailureAt.get(serverId);
  if (failedAt !== undefined && Date.now() - failedAt < REFRESH_FAILURE_COOLDOWN_MS) return server;
  const prev = refreshChains.get(serverId) ?? Promise.resolve();
  const run = prev.then(() => refreshServerToken(serverId));
  refreshChains.set(serverId, run.catch(() => { /* handled inside refreshServerToken */ }));
  await run;
  return findServer(serverId) ?? server;
}

