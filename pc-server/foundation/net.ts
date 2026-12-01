// foundation/net.ts — Proxy and network utilities
// Rule: pure functions, never read state directly; callers pass ProxyConfig.

import { isRecord } from "./utils";
import { RUNNING_IN_CONTAINER, RUNTIME_PLATFORM } from "./platform";
import { defaultPreferredPort } from "./port-binding";
import type { ProxyConfig , ProxyMode } from "./types";

export let lastDetectedSystemProxy: string | undefined;
// Actual listening port (assigned after Bun.serve binds). May differ from preferredPort
// after port fallback; proxyStatusPayload returns it to the UI.
let actualServingPort: number | undefined;
export function setActualServingPort(port: number) { actualServingPort = port; }
export function getActualServingPort(): number | undefined { return actualServingPort; }

// ── Branded User-Agent (§7.3) ────────────────────────────────────────────
// Outbound requests without an explicit UA previously sent Bun's default "Bun/<version>".
// Use a branded UA instead.
//
// Lazy resolution avoids ESM circular TDZ with updates/index.ts (which imports fetchWithTimeout
// from this module). Cached once since APP_VERSION is constant per process.
import { APP_VERSION } from "../updates/index";
let cachedDefaultUserAgent: string | undefined;
export function getDefaultUserAgent(): string {
  return (cachedDefaultUserAgent ??= `RikkaHub-Desktop/${APP_VERSION}`);
}

/** Effective UA: custom UA from Settings -> Network -> Port & Requests (trimmed), or branded default.
 *  Matches Android DataSourceModule interceptor: userAgent.trim().ifEmpty { default }. */
export function resolveUserAgent(cfg: ProxyConfig | undefined | null): string {
  const custom = cfg?.userAgent?.trim();
  return custom ? custom : getDefaultUserAgent();
}

export function parseProxyServerValue(value: string): string | undefined {
  if (!value) return undefined;
  // `ProxyServer` can be either a single endpoint ("127.0.0.1:7890") or per-protocol
  // ("http=127.0.0.1:7890;https=127.0.0.1:7891;ftp=..."). Prefer the https= variant for
  // outbound API calls; fall back to http= or the bare endpoint.
  if (value.includes("=")) {
    const map = new Map<string, string>();
    for (const piece of value.split(";")) {
      const [k, v] = piece.split("=");
      if (k && v) map.set(k.trim().toLowerCase(), v.trim());
    }
    // P0-3: Do not fall back to socks=. Bun fetch only supports http/https proxies; using a
    // SOCKS port as HTTP hangs CONNECT. Return undefined when registry only has socks=.
    const target = map.get("https") ?? map.get("http");
    if (!target) return undefined;
    return /^https?:\/\//i.test(target) ? target : `http://${target}`;
  }
  return /^https?:\/\//i.test(value) ? value : `http://${value}`;
}

// R1-7: async reg/gsettings reads via Bun.spawn to avoid blocking the event loop in the
// fetch interceptor. Hot path reads cached readSystemProxy; these run on warmup/refresh/detect.
async function runCommandText(cmd: string[]): Promise<{ exitCode: number; stdout: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  return { exitCode, stdout };
}

export async function readWindowsSystemProxy(): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  try {
    const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
    const enable = await runCommandText(["reg", "query", key, "/v", "ProxyEnable"]);
    if (enable.exitCode !== 0) return undefined;
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enable.stdout)) return undefined;
    const server = await runCommandText(["reg", "query", key, "/v", "ProxyServer"]);
    if (server.exitCode !== 0) return undefined;
    const match = server.stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!match) return undefined;
    return parseProxyServerValue(match[1].trim());
  } catch {
    return undefined;
  }
}

// Linux GNOME proxy reader (gsettings). Handles mode='manual' only; 'none' returns undefined;
// 'auto' (PAC) is unsupported. KDE users can configure manual proxy in UI.
export async function readGnomeProxy(): Promise<string | undefined> {
  if (process.platform !== "linux") return undefined;
  try {
    const get = async (args: string[]) => (await runCommandText(["gsettings", ...args])).stdout.trim();
    const modeRaw = await get(["get", "org.gnome.system.proxy", "mode"]);
    if (!modeRaw || modeRaw === "'none'") return undefined;
    if (modeRaw !== "'manual'") return undefined; // 'auto' (PAC) not implemented
    const host = (await get(["get", "org.gnome.system.proxy.http", "host"])).replace(/^'|'$/g, "");
    const port = await get(["get", "org.gnome.system.proxy.http", "port"]);
    if (!host || !port || host === "''" || port === "0") return undefined;
    return `http://${host}:${port}`;
  } catch {
    return undefined;
  }
}

// Topic 10-2: PAC (Proxy Auto-Config) presence probe for the 'Detect System Proxy' diagnostic.
// Not used in resolveEffectiveProxy; failures are treated as no PAC.
export async function detectSystemPacUrl(): Promise<string | undefined> {
  try {
    if (RUNTIME_PLATFORM === "win") {
      const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
      const res = await runCommandText(["reg", "query", key, "/v", "AutoConfigURL"]);
      if (res.exitCode !== 0) return undefined;
      const match = res.stdout.match(/AutoConfigURL\s+REG_SZ\s+([^\r\n]+)/i);
      return match?.[1]?.trim() || undefined;
    }
    if (RUNTIME_PLATFORM === "linux" && !RUNNING_IN_CONTAINER) {
      const mode = (await runCommandText(["gsettings", "get", "org.gnome.system.proxy", "mode"])).stdout.trim();
      if (mode !== "'auto'") return undefined;
      const url = (await runCommandText(["gsettings", "get", "org.gnome.system.proxy", "autoconfig-url"])).stdout
        .trim()
        .replace(/^'|'$/g, "");
      // GNOME mode='auto' means PAC; url may be empty (WPAD) and still counts as PAC.
      return url || "wpad";
    }
  } catch {
    // Purely diagnostic; probe errors must never affect the main detection flow.
  }
  return undefined;
}

export async function detectSystemProxy(): Promise<string | undefined> {
  if (RUNTIME_PLATFORM === "win") return readWindowsSystemProxy();
  if (RUNTIME_PLATFORM === "linux" && !RUNNING_IN_CONTAINER) return readGnomeProxy();
  return undefined;
}

let systemProxyCache: { value: string | undefined; ts: number } | null = null;
export const SYSTEM_PROXY_TTL_MS = 2000;
let systemProxyRefreshInFlight = false;

function scheduleSystemProxyRefresh(): void {
  if (systemProxyRefreshInFlight) return;
  systemProxyRefreshInFlight = true;
  void detectSystemProxy()
    .then((value) => { systemProxyCache = { value, ts: Date.now() }; })
    .finally(() => { systemProxyRefreshInFlight = false; });
}

/** R1-7: warm up system proxy cache at startup before the first outbound fetch. */
export async function primeSystemProxyCache(): Promise<void> {
  systemProxyCache = { value: await detectSystemProxy(), ts: Date.now() };
}

/** R1-7: synchronous cache read for the per-request fetch interceptor (stale-while-revalidate).
 *  Returns stale value on TTL expiry and triggers a single-flight background refresh.
 *  Cold cache returns undefined (direct) and triggers background refresh. */
export function readSystemProxy(): string | undefined {
  if (!systemProxyCache) {
    scheduleSystemProxyRefresh();
    return undefined;
  }
  if (Date.now() - systemProxyCache.ts >= SYSTEM_PROXY_TTL_MS) scheduleSystemProxyRefresh();
  return systemProxyCache.value;
}

export function composeProxyUrl(base: string, username: string, password: string): string {
  const trimmed = base.trim();
  if (!trimmed) return "";
  if (!username && !password) return trimmed;
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
    // The WHATWG URL setter encodes the value itself — don't pre-encode or we end up
    // double-escaping characters like "@" in `user@example.com` into "user%2540example.com".
    if (username) url.username = username;
    if (password) url.password = password;
    return url.toString();
  } catch {
    return trimmed;
  }
}

export function resolveEffectiveProxy(cfg: ProxyConfig): { url: string | undefined; source: "manual" | "system" | "env" | "none" } {
  const mode = cfg?.mode ?? "auto";

  if (mode === "direct") {
    // Force direct: ignore system proxy completely
    return { url: undefined, source: "none" };
  }

  if (mode === "env") {
    // Controlled by env (Docker): read current env for display only (applyEffectiveProxy is a no-op)
    const envUrl = process.env.HTTPS_PROXY?.trim() || process.env.HTTP_PROXY?.trim();
    return { url: envUrl || undefined, source: envUrl ? "env" : "none" };
  }

  if (mode === "manual") {
    const manual = cfg?.url?.trim();
    if (manual) {
      return { url: composeProxyUrl(manual, cfg!.username ?? "", cfg!.password ?? ""), source: "manual" };
    }
    return { url: undefined, source: "none" };
  }

  // mode === "auto": follow system proxy (Windows registry / GNOME gsettings)
  const system = readSystemProxy();
  lastDetectedSystemProxy = system;
  if (system) return { url: system, source: "system" };
  return { url: undefined, source: "none" };
}

export function applyEffectiveProxy(cfg: ProxyConfig) {
  // Per-request proxy application is handled by installProxyFetchInterceptor.
  // This function only logs; call sites remain unchanged.
  const mode = cfg?.mode ?? "auto";
  if (mode === "env") {
    const envUrl = process.env.HTTPS_PROXY?.trim() || process.env.HTTP_PROXY?.trim();
    console.log(envUrl ? `[proxy] env: ${redactProxyForLog(envUrl)}` : "[proxy] env: direct (no HTTPS_PROXY)");
    return;
  }
  const { url, source } = resolveEffectiveProxy(cfg);
  console.log(url ? `[proxy] ${source}: ${redactProxyForLog(url)}` : "[proxy] direct (no proxy)");
}

// bypassRules matching (ported from opencode proxy-from-env shouldProxy + kelivo CIDR).
// localhost/127.0.0.1/::1 always bypass. Supports exact domain, wildcards (*.example.com /
// .example.com), host:port, and IPv4 CIDR (10.0.0.0/8, applies to IP literals only).
export function shouldBypassProxy(targetUrl: string, userRules: string): boolean {
  let hostname: string;
  let port: number;
  try {
    const u = new URL(targetUrl);
    hostname = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    port = u.port ? parseInt(u.port, 10) : u.protocol === "https:" || u.protocol === "wss:" ? 443 : 80;
  } catch {
    return false; // Unparseable URL: do not bypass; let caller handle the error
  }
  const noProxy = `localhost,127.0.0.1,::1,${userRules}`.toLowerCase();
  for (const rule of noProxy.split(/[,\s]/)) {
    const trimmed = rule.trim();
    if (!trimmed) continue;
    const parsed = trimmed.match(/^(.+):(\d+)$/);
    const rh = parsed ? parsed[1] : trimmed;
    const rp = parsed ? parseInt(parsed[2], 10) : 0;
    if (rp && rp !== port) continue; // Port-scoped rule mismatch
    if (rh === "*") return true; // Bypass all
    if (rh.includes("/")) {
      // CIDR range (10.0.0.0/8): target must be an IPv4 literal
      if (ipInCidr(hostname, rh)) return true;
      continue;
    }
    if (rh.startsWith("*")) {
      // *.example.com matches example.com and subdomains
      if (hostname === rh.slice(2) || hostname.endsWith(rh.slice(1))) return true;
    } else if (rh.startsWith(".")) {
      // .example.com matches subdomains
      if (hostname.endsWith(rh)) return true;
    } else {
      if (hostname === rh) return true;
    }
  }
  return false;
}

// Dotted-quad IPv4 -> unsigned 32-bit int. Returns null on invalid input.
export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const v = Number(p);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

// IPv4 CIDR range match (simplified from kelivo _matchesCidr).
// Format "10.0.0.0/8"; prefix 0 = match all, 32 = exact IP.
export function ipInCidr(ip: string, cidr: string): boolean {
  const ci = cidr.indexOf("/");
  if (ci < 0) return false;
  const net = cidr.slice(0, ci).trim();
  const prefix = parseInt(cidr.slice(ci + 1).trim(), 10);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToInt(ip);
  const netInt = ipv4ToInt(net);
  if (ipInt === null || netInt === null) return false;
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : ((1 << prefix) - 1) << (32 - prefix);
  return ((ipInt & mask) >>> 0) === ((netInt & mask) >>> 0);
}

// Bun fetch snapshots HTTPS_PROXY/HTTP_PROXY/NO_PROXY on the first request and locks them.
// Install this interceptor early at startup before any fetch:
//   - Non-container: clear env so Bun doesn't lock a stale proxy
//   - Container (mode=env): preserve Docker-injected HTTPS_PROXY
//   - Wrap globalThis.fetch to pass per-request proxy options dynamically
export function installProxyFetchInterceptor(getProxyConfig: () => ProxyConfig): void {
  if (!RUNNING_IN_CONTAINER) {
    delete process.env.HTTPS_PROXY;
    delete process.env.HTTP_PROXY;
    delete process.env.https_proxy;
    delete process.env.http_proxy;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = function (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
    // Caller passed explicit proxy (e.g. /settings/proxy/test): respect without intercepting
    const explicitProxy = (init as (RequestInit & { proxy?: string }) | undefined)?.proxy;
    if (explicitProxy !== undefined) {
      return originalFetch(input, init);
    }

    // ── Disable Bun's 300s socket idle timer (inherited by all engines) ────────
    // Bun's default 300s idle timer kills reasoning models thinking >300s before headers.
    //
    // Our app-level watchdogs (headerTimeoutMs / STREAM_IDLE / AbortSignal.timeout) own all timing.
    //
    // Guards: respect explicit init.timeout, and skip Request object inputs.
    const explicitTimeout = (init as (RequestInit & { timeout?: number | boolean }) | undefined)?.timeout;
    const shouldDisableIdle = !(input instanceof Request) && explicitTimeout === undefined;
    let effectiveInit = shouldDisableIdle
      ? ({ ...(init as RequestInit), timeout: 0 } as RequestInit & { timeout: number })
      : init;

    // ── Outbound headers: disable SSE compression + branded/custom User-Agent ──
    // Applies to all globalThis.fetch calls (skipping Request inputs; respects caller headers).
    //   1. SSE: set accept-encoding: identity so proxies/upstreams don't buffer compressed chunks.
    //   2. User-Agent (§7.3): inject effective UA when caller didn't set one.
    const isRequestObject = input instanceof Request;
    if (!isRequestObject) {
      const headers = new Headers(effectiveInit?.headers as HeadersInit | undefined);
      let headersMutated = false;
      if ((headers.get("accept") ?? "").includes("text/event-stream") && !headers.has("accept-encoding")) {
        headers.set("accept-encoding", "identity");
        headersMutated = true;
      }
      if (!headers.has("user-agent")) {
        headers.set("user-agent", resolveUserAgent(getProxyConfig()));
        headersMutated = true;
      }
      if (headersMutated) {
        effectiveInit = { ...(effectiveInit as RequestInit), headers } as typeof effectiveInit;
      }
    }

    let target = "";
    if (typeof input === "string") target = input;
    else if (input instanceof URL) target = input.href;
    else if (input instanceof Request) target = input.url;
    const cfg = getProxyConfig();
    const mode = cfg?.mode ?? "auto";
    let proxy: string | undefined;
    // env mode (Docker): don't inject, let Bun use snapshotted Docker env.
    // direct: force direct. auto/manual: decide via resolveEffectiveProxy + bypass.
    if (mode !== "env" && mode !== "direct") {
      const { url } = resolveEffectiveProxy(cfg);
      if (url && !shouldBypassProxy(target, cfg?.bypassRules ?? "")) {
        proxy = url;
      }
    }
    if (proxy) {
      return originalFetch(input, { ...(effectiveInit as RequestInit), proxy } as RequestInit & { proxy: string });
    }
    return originalFetch(input, effectiveInit);
  } as typeof fetch;
}

export function redactProxyForLog(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.password) parsed.password = "***";
    return parsed.toString();
  } catch {
    return url;
  }
}

// P1-6: detect whether a fetch error looks like a proxy failure (ECONNREFUSED/ECONNRESET/407/CONNECT).
// Returns a friendly hint when a proxy is active, or null otherwise.
export function classifyProxyError(err: unknown, cfg: ProxyConfig): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  if (!/ECONNREFUSED|ECONNRESET|EPIPE|_tunnel|proxy connect|407|Unable to connect|fetch failed/i.test(msg)) {
    return null;
  }
  const { url, source } = resolveEffectiveProxy(cfg);
  if (!url && source === "none") return null; // No proxy active; regular network/API error
  const display = url ? redactProxyForLog(url) : "System proxy";
  return `Proxy connection failed (${display}) — check your proxy host/port/credentials, or switch to Direct in Settings -> Network -> Proxy.\n[Original error] ${msg}`;
}

// Shared error formatter for test endpoints (provider/search/image/stream): returns proxy hint if matched.
export function friendlyRequestError(err: unknown, cfg: ProxyConfig): string {
  return classifyProxyError(err, cfg) ?? (err instanceof Error ? err.message : String(err));
}

export function proxyStatusPayload(cfg: ProxyConfig) {
  const { url, source } = resolveEffectiveProxy(cfg);
  // Strip credentials from the URL we send back to the UI — the UI shows the username/password
  // fields separately, no need to echo them in the "active proxy" footer.
  let displayUrl: string | undefined;
  if (url) {
    try {
      const parsed = new URL(url);
      parsed.username = "";
      parsed.password = "";
      displayUrl = parsed.toString().replace(/\/$/, "");
    } catch {
      displayUrl = url;
    }
  }
  return {
    activeUrl: displayUrl ?? null,
    source, // "manual" | "system" | "env" | "none"
    detectedSystemProxy: lastDetectedSystemProxy ?? null,
    // Current mode and container flag for UI branching (containerMode locks mode=env read-only)
    mode: cfg?.mode ?? "auto",
    containerMode: RUNNING_IN_CONTAINER,
    // Actual listening port (may differ from preferredPort after fallback), shown in UI
    runningPort: actualServingPort ?? null,
    // Platform default port (container 8080 / desktop default) for UI placeholders.
    defaultPort: defaultPreferredPort(RUNNING_IN_CONTAINER),
    // Branded default UA for UI placeholder/reset target.
    defaultUserAgent: getDefaultUserAgent(),
  };
}

export function normalizeProxyConfig(value: unknown): ProxyConfig {
  const raw = isRecord(value) ? value : {};
  const url = String(raw.url ?? "").trim();
  const username = String(raw.username ?? "");
  const password = String(raw.password ?? "");
  const bypassRules = String(raw.bypassRules ?? "").trim();
  const userAgent = String(raw.userAgent ?? "").trim();
  const rawMode = raw.mode;
  let mode: ProxyMode;
  if (rawMode === "auto" || rawMode === "manual" || rawMode === "direct" || rawMode === "env") {
    mode = rawMode;
  } else {
    // Legacy settings without valid mode -> infer by platform:
    //   url set -> manual; no url + container -> env; no url + desktop -> auto
    if (url) mode = "manual";
    else if (RUNNING_IN_CONTAINER) mode = "env";
    else mode = "auto";
  }
  return { mode, url, username, password, bypassRules, userAgent };
}

// Port setting: integer in [1, 65535] or null (auto). Anything out of range / wrong type
// normalizes back to null so a corrupt state.json can never wedge the server on an invalid port.
export function normalizePreferredPort(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    const n = Math.trunc(value);
    if (n >= 1 && n <= 65535) return n;
  }
  return null;
}

// ── Unified outbound fetch (Audit 6-2) ───────────────────────────────────
// Default 30s total timeout (combined with caller signal if provided) to prevent hung
// promises on half-open/blackhole connections. Not for long-running chat streams or large downloads.
export const DEFAULT_OUTBOUND_TIMEOUT_MS = 30_000;

export interface FetchWithTimeoutInit extends RequestInit {
  /** Total timeout cap; defaults to DEFAULT_OUTBOUND_TIMEOUT_MS. Covers body reads too. */
  timeoutMs?: number;
}

export function fetchWithTimeout(url: string | URL, init: FetchWithTimeoutInit = {}): Promise<Response> {
  const { timeoutMs = DEFAULT_OUTBOUND_TIMEOUT_MS, signal, ...rest } = init;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  // No Bun timeout key needed: the fetch interceptor already injects timeout:0 globally.
  return fetch(url, { ...rest, signal: combined });
}

/** Wrap an async read (typically reader.read()) with an idle timeout; rejects after timeoutMs
 *  so blackhole upstream connections fail fast. Caller should abort in catch to close the socket. */
export function readWithIdleTimeout<T>(read: () => Promise<T>, timeoutMs: number, errorMessage?: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    read(),
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(errorMessage ?? `Stream idle timeout: no data received from upstream for ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      );
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
