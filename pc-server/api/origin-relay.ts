// api/origin-relay.ts — HTTP layer for UI origin relay: record IO, temporary listener on old origin,
// relay page, POST validation, and landing injection (pure policy lives in foundation/origin-relay.ts).
//
// Lifecycle: startup planOriginRelay -> startSession opens a temporary listener on the old origin
// (single attempt, no port fallback) -> UI visits relay page -> page POSTs allowlisted localStorage
// (gated by Origin + one-time nonce, accepted once) -> redirects to new origin with nonce -> main
// listener injects payload, writes record, and closes temp listener after 1s. Landing is terminal:
// once a document lands on the desktop origin, the session ends and the record is written.
// On exit or 10-min timeout before landing, close without writing the record so next startup retries.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { reportError } from "../observability/app-errors";
import {
  RELAY_POST_PATH,
  RELAY_QUERY_KEY,
  allRelayKeys,
  buildLandingInjection,
  buildRelayPageScript,
  filterRelayEntries,
  parseUiOriginRecord,
  serializeUiOriginRecord,
} from "../foundation/origin-relay";
import { bindFirstUsable, resolveListenHostnames, stopListeners, type StoppableListener } from "../foundation/port-binding";
import { HTML_CSP, resolveStaticRoot } from "./static";

/** POST body limit: far above max allowlisted key size; 413 triggers go(false) directly to new origin. */
const RELAY_MAX_BODY_BYTES = 1024 * 1024;

/** Grace delay before closing temp listener after landing (1s for in-flight POST/page teardown). */
const RELAY_CLOSE_AFTER_LANDING_MS = 1000;

/** Safety timeout for temp listener: close without writing record if unlanded, so next startup retries. */
const RELAY_SESSION_CAP_MS = 10 * 60_000;

/** Minimal fallback relay page when splash.html is unreadable (matches splash light/dark background). */
const FALLBACK_RELAY_PAGE_HTML =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<title>RikkaHub</title><style>html,body{margin:0;height:100%;background:oklch(.992 .002 240)}' +
  '@media (prefers-color-scheme:dark){html,body{background:oklch(.12 .006 240)}}</style></head><body></body></html>';

// --- Record file (dataDir/ui-origin.json, atomic write, excluded from backups) ---

export function readUiOriginRecord(recordPath: string): string | null {
  let raw: string;
  try {
    raw = readFileSync(recordPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    // Treat read errors as no record: worst case relay is skipped, never block startup.
    reportError("internal", "info", "Failed to read ui-origin.json; treating as no record", err, "ui_origin_record_unreadable");
    return null;
  }
  const record = parseUiOriginRecord(raw);
  if (!record && raw.trim().length > 0) {
    reportError("internal", "info", "Invalid ui-origin.json content; treating as no record (will rewrite on next landing)", undefined, "ui_origin_record_corrupt");
  }
  return record?.origin ?? null;
}

export function writeUiOriginRecord(recordPath: string, origin: string): void {
  try {
    mkdirSync(dirname(recordPath), { recursive: true });
    const tempPath = `${recordPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tempPath, serializeUiOriginRecord(origin, Date.now()));
    renameSync(tempPath, recordPath);
  } catch (err) {
    // Write failure only affects future origin relay, no data loss; log at info level.
    reportError("internal", "info", "Failed to write ui-origin.json", err, "ui_origin_record_write_failed");
  }
}

// --- Session and coordinator --------------------------------------------------

export interface RelaySession {
  readonly fromOrigin: string;
  /** Initial URL for UI consumer: relay page on the old origin (root path). */
  readonly entryUrl: string;
  /** Immediately close temp listener without writing record (migration incomplete). */
  stop(): void;
}

export interface OriginRelayApi {
  /** Start temp listener on old origin. Returns null if port is unavailable (abandon relay without affecting startup). */
  startSession(fromOrigin: string): RelaySession | null;
  /** Called by main listener before routeStatic. On desktop origin document landing: writes record
   *  and, if an active session matches the query token, returns the payload block to inject into <head>.
   *  Only Host matching desktop origin counts (LAN IP/domain access is ignored). */
  noteDocumentLanding(request: Request, url: URL): string | undefined;
  /** Close all temp listeners on server shutdown (without writing record). */
  stopAll(): void;
}

interface RelaySessionState {
  fromOrigin: string;
  nonce: string;
  listeners: StoppableListener[];
  /** Allowlisted data POSTed from relay page; null if not yet received. */
  payload: Record<string, string> | null;
  received: boolean;
  stopped: boolean;
  capTimer: ReturnType<typeof setTimeout> | null;
  landingCloseTimer: ReturnType<typeof setTimeout> | null;
}

interface RelayRuntime {
  state: RelaySessionState;
  keys: string[];
  toOrigin: string;
  splashHtml: string | null;
  landingCloseTimer: ReturnType<typeof setTimeout> | null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  // Length branch is not constant-time, but only leaks length; nonce comparison is constant-time.
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function readSplashHtml(): string | null {
  const root = resolveStaticRoot();
  if (!root) return null;
  try {
    return readFileSync(join(root, "splash.html"), "utf8");
  } catch {
    // Static root exists but splash.html is missing: fall back to minimal page.
    return null;
  }
}

function injectAfterHeadOpen(html: string, snippet: string): string {
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (headOpen) => headOpen + snippet);
  // Fallback if template unexpectedly lacks <head> so the script is always injected.
  return FALLBACK_RELAY_PAGE_HTML.replace("</head>", `${snippet}</head>`);
}

function handleRelayRequest(rt: RelayRuntime, request: Request): Response | Promise<Response> {
  try {
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === RELAY_POST_PATH) {
      return handleRelayPost(rt, request);
    }
    const dest = request.headers.get("sec-fetch-dest");
    if (request.method === "GET" && (dest === null || dest === "document")) {
      return relayPageResponse(rt, url);
    }
    return new Response("Not Found", { status: 404 });
  } catch (err) {
    // Temp listener only serves relay: return 500 on error; page 1.5s timeout redirects to new origin.
    reportError("internal", "warn", "Origin relay temp listener handler error", err, "origin_relay_handler_error");
    return new Response("Internal Server Error", { status: 500 });
  }
}

async function handleRelayPost(rt: RelayRuntime, request: Request): Promise<Response> {
  const { state } = rt;
  // Gate 1: Origin must equal old origin (Chromium always sends Origin on POST; reject if missing).
  const origin = request.headers.get("origin");
  if (!origin || origin.trim().toLowerCase() !== state.fromOrigin.toLowerCase()) {
    return new Response("Forbidden", { status: 403 });
  }
  // Accept once only: prevent overwrite from multiple windows or replays.
  if (state.received) return new Response("Gone", { status: 410 });
  let body: unknown;
  try {
    body = JSON.parse((await request.text()) || "null");
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  const rec = (body ?? {}) as { n?: unknown; entries?: unknown };
  // Gate 2: one-time nonce with constant-time comparison (embedded only in relay page HTML).
  if (typeof rec.n !== "string" || !constantTimeEquals(rec.n, state.nonce)) {
    return new Response("Forbidden", { status: 403 });
  }
  state.payload = filterRelayEntries(rec.entries, rt.keys);
  state.received = true;
  return new Response(null, { status: 204 });
}

function relayPageResponse(rt: RelayRuntime, url: URL): Response {
  // Target origin is hardcoded server-side (prevents open redirect); preserve path and query.
  const to = `${rt.toOrigin}${url.pathname}${url.search}`;
  const script = buildRelayPageScript({ to, nonce: rt.state.nonce, keys: rt.keys });
  const html = injectAfterHeadOpen(rt.splashHtml ?? FALLBACK_RELAY_PAGE_HTML, `<script>${script}</script>`);
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

function stopRelayRuntime(rt: RelayRuntime): void {
  const { state } = rt;
  if (state.stopped) return;
  state.stopped = true;
  if (state.capTimer) clearTimeout(state.capTimer);
  if (state.landingCloseTimer) clearTimeout(state.landingCloseTimer);
  stopListeners(state.listeners);
}

export function createOriginRelayApi(opts: {
  recordPath: string;
  currentOrigin: string;
  /** Pre-read record value (avoids double read with planOriginRelay); null = no record. */
  recordedOrigin?: string | null;
  /** Test injection: fixed nonce. */
  randomNonce?: () => string;
}): OriginRelayApi {
  const { recordPath, currentOrigin } = opts;
  const makeNonce = opts.randomNonce ?? (() => randomBytes(16).toString("base64url"));
  // Desktop origin Host (e.g. "localhost:17455"); landing check matches only this.
  let desktopHost = "";
  try {
    desktopHost = new URL(currentOrigin).host.toLowerCase();
  } catch {
    // currentOrigin is built by server.ts via uiOrigin(port) and always parses; defensive branch.
  }
  let lastRecordedOrigin = opts.recordedOrigin ?? null;
  let runtime: RelayRuntime | null = null;

  const persistRecord = (): void => {
    if (lastRecordedOrigin === currentOrigin) return;
    lastRecordedOrigin = currentOrigin;
    writeUiOriginRecord(recordPath, currentOrigin);
  };

  return {
    startSession(fromOrigin: string): RelaySession | null {
      if (runtime && !runtime.state.stopped) stopRelayRuntime(runtime);
      let fromUrl: URL;
      try {
        fromUrl = new URL(fromOrigin);
      } catch {
        return null;
      }
      const port = Number(fromUrl.port);
      if (!(port > 0 && port <= 65535)) return null;
      const state: RelaySessionState = {
        fromOrigin,
        nonce: makeNonce(),
        listeners: [],
        payload: null,
        received: false,
        stopped: false,
        capTimer: null,
        landingCloseTimer: null,
      };
      const rt: RelayRuntime = {
        state,
        keys: allRelayKeys(),
        toOrigin: currentOrigin,
        splashHtml: readSplashHtml(),
        landingCloseTimer: null,
      };
      // Single attempt, no fallback: if old port is taken, abandon relay.
      // Bind both 127.0.0.1 and ::1 for localhost (avoids #62 where WebView tries ::1 first).
      const bound = bindFirstUsable(
        [{ port, hostnames: resolveListenHostnames(fromUrl.hostname) }],
        (hostname, listenPort) =>
          Bun.serve({
            hostname,
            port: listenPort,
            idleTimeout: 0,
            maxRequestBodySize: RELAY_MAX_BODY_BYTES,
            fetch: (request) => handleRelayRequest(rt, request),
          }),
      );
      if (!bound.ok) return null;
      state.listeners = bound.listeners;
      state.capTimer = setTimeout(() => stopRelayRuntime(rt), RELAY_SESSION_CAP_MS);
      state.capTimer.unref?.();
      runtime = rt;
      return {
        fromOrigin,
        entryUrl: `${fromOrigin}/`,
        stop: () => stopRelayRuntime(rt),
      };
    },

    noteDocumentLanding(request: Request, url: URL): string | undefined {
      if (request.headers.get("sec-fetch-dest") !== "document") return undefined;
      const host = request.headers.get("host")?.trim().toLowerCase();
      if (host !== desktopHost) return undefined;
      // Desktop origin landing: record current origin regardless of whether a relay session is active.
      persistRecord();
      const rt = runtime;
      if (!rt) return undefined;
      const provided = url.searchParams.get(RELAY_QUERY_KEY);
      const payload = rt.state.payload;
      const matched = payload !== null && provided !== null && constantTimeEquals(provided, rt.state.nonce);
      // Landing is terminal: end session and schedule temp listener close regardless of token match
      // (discard stale pending data once UI is active on the new origin).
      if (!rt.state.stopped && !rt.landingCloseTimer) {
        rt.landingCloseTimer = setTimeout(() => stopRelayRuntime(rt), RELAY_CLOSE_AFTER_LANDING_MS);
        rt.landingCloseTimer.unref?.();
      }
      rt.state.payload = null;
      if (!matched || payload === null) return undefined;
      return buildLandingInjection(payload);
    },

    stopAll(): void {
      if (runtime) stopRelayRuntime(runtime);
    },
  };
}
