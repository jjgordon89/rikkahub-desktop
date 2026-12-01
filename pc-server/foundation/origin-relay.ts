// foundation/origin-relay.ts — UI origin relay: pure decision logic, allowlist, and page builder (issue #62 default port change)
//
// Browsers isolate localStorage by origin (scheme+host+port). When the desktop UI moves from an old
// origin (e.g. http://localhost:8080) to a new one (http://localhost:17455), UI state under the old
// origin (tabs/split layout, pre-paint, proxy test URL, web token) would vanish. Relay = on first
// launch after upgrade, serve a temporary relay page on the old origin that posts allowlisted
// localStorage via server memory to the new origin using a one-time nonce. Any failure degrades gracefully.
//
// General: not tied to one port change; manual port changes, fallback recovery, or host changes
// (localhost -> 127.0.0.1) all use the same path whenever recorded origin differs from current.
//
// Rule: pure module (zero I/O, zero Bun/Node imports) — web-ui imports allowlist and query keys
// via @server, so runtime deps would break browser bundling.
// HTTP layer (temp listener, POST validation, landing injection, record I/O) lives in api/origin-relay.ts.

import { isLoopbackHostname } from "./loopback";
//
// Security model (threat: external page forging import or exfiltrating data):
//   - Data stays on loopback in server memory, never persisted (ui-origin.json only stores origin),
//     never in URLs (nonce is only a ticket) or logs;
//   - Only the page with the nonce can import; nonce is embedded in relay HTML (no query params,
//     preventing open redirects), constant-time compared, single-use;
//   - Allowlist has a single source of truth here; contract tests ensure keys exist in web-ui
//     and sensitive keys (settings mirrors with API keys) are excluded.

/** Query key for relay ticket on landing URL; root.tsx strips it unconditionally so refresh won't re-trigger. */
export const RELAY_QUERY_KEY = "rikkahub-relay";

/** Element ID of the data block in landing page <head> (root.tsx reads and removes it). */
export const RELAY_SCRIPT_ID = "rikkahub-relay";

/** Endpoint where the relay page POSTs data to the temp listener. Uses __rikkahub prefix to avoid /api collision. */
export const RELAY_POST_PATH = "/__rikkahub/relay";

/**
 * localStorage keys migrated across UI origins (single source of truth, shared with frontend via @server).
 * Only includes UI state that cannot be auto-rebuilt; caches (settings/lists/schema mirrors) rebuild
 * automatically, and sensitive keys (API keys) are excluded (locked by contract tests).
 */
export const ORIGIN_RELAY_KEYS: readonly string[] = [
  // Open tabs and split layout
  "rikkahub.container-tabs.v2",
  // Proxy test URL (UI preference)
  "rikkahub:proxy-test-url",
  // First-frame pre-paint: root font size / font stack (prevents default flash)
  "rikkahub.prepaint.v1",
  // First-frame pre-paint: light/dark mode (prevents white flash for dark mode users)
  "rikkahub.prepaint.theme.v1",
  // Web access token: issued by this server; loopback relay avoids forcing password re-login
  "rikkahub:web-auth",
];

/** [LEGACY-MIGRATION: pre-v4-ui-origin]
 * Legacy (<= v3) localStorage theme keys (theme-provider.tsx storageKey="vite-ui-theme").
 * Migrated so users upgrading across versions still run the one-time theme-to-backend migration.
 * Removal: delete this array once v3 and earlier DAU < 1% and 2+ releases after v4.
 *
 */
export const LEGACY_RELAY_KEYS: readonly string[] = [
  "vite-ui-theme",
  "vite-ui-theme-color",
  "vite-ui-theme-user-themes",
  "vite-ui-theme-custom-light",
  "vite-ui-theme-custom-dark",
];

/** Full set of keys read by the relay page and accepted by POST validation. */
export function allRelayKeys(): string[] {
  return [...ORIGIN_RELAY_KEYS, ...LEGACY_RELAY_KEYS];
}

/** [LEGACY-MIGRATION: pre-v4-ui-origin] Default port for <= 2.0.0-preview-v3, used only
 *  for legacy origin inference below; remove together with inferPreV4UiOrigin. */
export const LEGACY_DEFAULT_PORT = 8080;

// ─── Record file (ui-origin.json) shape & validation; I/O is in api/origin-relay.ts ───

export interface UiOriginRecord {
  v: 1;
  origin: string;
  updatedAt: number;
}

/** Validate record: missing/corrupt/invalid fields return null (never blocks startup).
 *  v is reserved for future schema evolution. */
export function parseUiOriginRecord(raw: string | null): UiOriginRecord | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.v !== 1 || typeof rec.origin !== "string" || typeof rec.updatedAt !== "number") return null;
  try {
    new URL(rec.origin);
  } catch {
    return null;
  }
  return { v: 1, origin: rec.origin, updatedAt: rec.updatedAt };
}

export function serializeUiOriginRecord(origin: string, updatedAt: number): string {
  return JSON.stringify({ v: 1, origin, updatedAt });
}

// ─── Startup decision (pure functions) ────────────────────────────────────────

export type OriginRelayPlan = { kind: "none" } | { kind: "relay"; fromOrigin: string };

/** Normalize to lowercase-host http origin without trailing slash; non-http/invalid -> null.
 *  Our own records are always `http://localhost:<port>`; normalization guards manual edits. */
function normalizeHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** [LEGACY-MIGRATION: pre-v4-ui-origin] Infer legacy (<= v3) UI origin: previously always
 *  localhost with settings.preferredPort or legacy default 8080. Missing record + existing
 *  state.json -> upgrade, infer old origin; fresh install -> no relay. */

export function inferPreV4UiOrigin(opts: { hadStateBeforeBoot: boolean; peekedPreferredPort: number | null }): string | null {
  if (!opts.hadStateBeforeBoot) return null;
  return `http://localhost:${opts.peekedPreferredPort ?? LEGACY_DEFAULT_PORT}`;
}

/** Sole startup decision point for whether and where to relay. Rules (unit-tested):
 *  1. No UI shell / non-loopback bind / container -> none (avoid binding production ports);
 *
 *  2. Old origin = recorded value or legacy inference ([LEGACY-MIGRATION]); fresh install -> none;
 *  3. Old origin equals current -> none (normal launch, zero overhead);
 *  4. Old origin host is non-loopback -> none (guard against tampered records);
 *  5. Otherwise -> relay. */
export function planOriginRelay(opts: {
  recordedOrigin: string | null;
  currentOrigin: string;
  uiConsumer: boolean;
  loopbackIntent: boolean;
  inContainer: boolean;
  /** [LEGACY-MIGRATION: pre-v4-ui-origin] */
  hadStateBeforeBoot: boolean;
  /** [LEGACY-MIGRATION: pre-v4-ui-origin] */
  peekedPreferredPort: number | null;
}): OriginRelayPlan {
  const { recordedOrigin, currentOrigin, uiConsumer, loopbackIntent, inContainer } = opts;
  if (!uiConsumer || !loopbackIntent || inContainer) return { kind: "none" };
  // Record present but invalid (non-http / unparseable) -> none: treat record as authoritative,
  // do not guess (only fall back to legacy inference when record is absent).
  const fromOrigin = recordedOrigin !== null
    ? normalizeHttpOrigin(recordedOrigin)
    : inferPreV4UiOrigin(opts);
  if (fromOrigin === null) return { kind: "none" };
  if (fromOrigin === normalizeHttpOrigin(currentOrigin)) return { kind: "none" };
  if (!isLoopbackHostname(new URL(fromOrigin).hostname)) return { kind: "none" };
  return { kind: "relay", fromOrigin };
}

// ─── Page builder (pure strings; values embedded via JSON.stringify) ───────────

/** Relay page inline script: reads allowlisted localStorage -> POSTs to temp listener (redirects
 *  with nonce on success; any failure or 1.5s timeout redirects to new origin without ticket).
 *  Preserves original path and query so the user lands in place. */
export function buildRelayPageScript(opts: { to: string; nonce: string; keys: readonly string[] }): string {
  const to = JSON.stringify(opts.to);
  const nonce = JSON.stringify(opts.nonce);
  const keys = JSON.stringify(opts.keys);
  return `(function(){window.__RIKKAHUB_RELAY__=1;var to=${to},n=${nonce},keys=${keys};try{var e={};for(var i=0;i<keys.length;i++){var v=localStorage.getItem(keys[i]);if(v!==null)e[keys[i]]=v}}catch(x){}var go=function(ok){location.replace(to+(ok?(to.indexOf("?")<0?"?":"&")+"${RELAY_QUERY_KEY}="+n:""))};var t=setTimeout(function(){go(false)},1500);fetch("${RELAY_POST_PATH}",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({n:n,entries:e})}).then(function(r){clearTimeout(t);go(r.ok)},function(){clearTimeout(t);go(false)})})();`;
}

/** Landing page data block: non-executable JSON (type="application/json"), unaffected by CSP;
 *  escapes `<` to prevent `</script>` breakout. root.tsx imports and removes the element. */
export function buildLandingInjection(entries: Record<string, string>): string {
  const json = JSON.stringify(entries).replace(/</g, "\\u003c");
  return `<script type="application/json" id="${RELAY_SCRIPT_ID}">${json}</script>`;
}

/** Allowlist filter for POST entries: key must be in allowedKeys and value must be a string;
 *  all others (incl. __proto__) are silently dropped as defense-in-depth. */
export function filterRelayEntries(value: unknown, allowedKeys: readonly string[]): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  const allowed = new Set(allowedKeys);
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (allowed.has(key) && typeof val === "string") out[key] = val;
  }
  return out;
}
