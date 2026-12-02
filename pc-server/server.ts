import { dataDir, statePath, uiOriginRecordPath } from "./foundation/paths";
import { RUNNING_IN_CONTAINER } from "./foundation/platform";
import { setActualServingPort } from "./foundation/net";
import { bindFirstUsable, DESKTOP_DEFAULT_PORT, defaultPreferredPort, isLoopbackHostname, planBindAttempts, resolveListenHostnames, stopListeners, uiOrigin } from "./foundation/port-binding";
import { planOriginRelay } from "./foundation/origin-relay";
import { createOriginRelayApi, readUiOriginRecord } from "./api/origin-relay";
import { flushSaveState, peekPreferredPort, saveState } from "./persistence/json-store";
import { asrRealtimeSessions, sendAsrAudio, startAsrRealtimeSession, stopAsrRealtimeSession } from "./media/asr";
import { error, json } from "./api/request";
import { startAnalytics } from "./app-config/analytics";
import { bootstrap } from "./bootstrap";
import { getStartupStatus, isStartupReady, markStartupFailed, markStartupReady } from "./foundation/startup-gate";
import { DataDirLockedError, acquireDataDirLock, releaseDataDirLock } from "./persistence/instance-lock";
import { runDataDirHygiene } from "./persistence/data-dir-hygiene";
import { generating } from "./conversations/generation-state";
import { assertExposedBindRequiresAuth, handleAuthTokenRequest, handleWebAuthStatus, isWebAuthAuthorized } from "./api/auth";
import { routeStatic } from "./api/static";
import { routeApi } from "./api/router";
import { hasProxyForwardHeaders, isLoopbackAddress, markRequestNetworkContext } from "./api/net-context";
import { loadModelsDev, modelsDevCache } from "./inference-engine/providers";
import { backfillModelDisplayNames } from "./model-providers/display-names";
import { checkpointConversationsDb, flushConvDirtyNow, getConversation, persistConversation } from "./conversations";

import process from "node:process";
import { existsSync } from "node:fs";
import { installProcessSafetyNet, reportError } from "./observability/app-errors";
import { bootCleanExit, bootMilestone, bootNote, bootTraceStartup, readPreviousCrashLog } from "./observability/boot-trace";
import { killTrackedDetachedChildren } from "./workspace/tools/shell";
import { maybeRunExtractionWorker } from "./files/extraction";

// Audit 4-2: install process-level exception handlers earliest to catch all startup/runtime
// timer and unhandled Promise errors (SIGINT/SIGTERM graceful shutdown is registered at EOF).
installProcessSafetyNet();

// Topic 4: document extraction worker branch — when spawned with RIKKAHUB_EXTRACT_WORKER=1,
// perform a single extraction and exit before acquiring dataDir lock or binding ports.
if (await maybeRunExtractionWorker()) {
  process.exit(process.exitCode ?? 0);
}

// R1 forensics: startup/crash black box. Starts right after worker branch.
// Archives any leftover crash pending file to server.log, then opens a new pending marker.
// Any IO failure degrades silently; bootCleanExit removes it on clean exit.
bootTraceStartup();
bootMilestone("process_started");

// R1-4: single-line diagnostic marker parsed by the Tauri shell (lib.rs) on stdout.
// In release builds stderr is hidden, so this carries the real startup failure reason to the dialog.
function emitStartupFatal(code: number, message: string): void {
  console.log(`RIKKAHUB_FATAL:${code}:${message.replace(/\s*\r?\n\s*/g, " ")}`);
  // R1 forensics: record JS startup failure in pending so next boot's capture preserves the reason.
  bootNote("startupFatal", `[code ${code}] ${message}`);
}

/** Single exit point for fatal startup errors: shell-visible FATAL marker + stderr + exit code. */
function abortStartup(code: number, message: string, logLine = message): never {
  emitStartupFatal(code, message);
  console.error(`[rikkahub-server] ${logLine}`);
  process.exit(code);
}

// 1-5/R1-1: acquire dataDir single-instance lock before binding ports so a duplicate instance
// never emits a port marker to the shell. Bootstrap (state load + migrations) runs async after Bun.serve.
try {
  acquireDataDirLock();
  bootMilestone("data_dir_lock_acquired");
} catch (err) {
  if (err instanceof DataDirLockedError) abortStartup(3, err.message);
  throw err;
}

const args = new Set(Bun.argv.slice(1));
const portIndex = Bun.argv.findIndex((arg) => arg === "--port");
const portEqualsArg = Bun.argv.find((arg) => arg.startsWith("--port="));
const portValue = portEqualsArg?.split("=")[1] ?? (portIndex >= 0 ? Bun.argv[portIndex + 1] : undefined);

if (process.platform === "linux") {
  const missing: string[] = [];
  const has = (cmd: string) => Bun.which(cmd) !== null;
  if (!has("unzip")) missing.push("unzip  (backup restore from ZIP)");
  if (!has("zip")) missing.push("zip  (backup export)");
  if (!has("wl-copy") && !has("xclip")) missing.push("wl-clipboard or xclip  (clipboard tool)");
  if (!has("espeak-ng")) missing.push("espeak-ng  (system TTS)");
  if (missing.length > 0) {
    console.warn("[startup] Missing optional Linux tools — some features will not work:");
    for (const dep of missing) console.warn(`  - ${dep}`);
  }
}

// [LEGACY-MIGRATION: pre-v4-ui-origin] hadStateBeforeBoot/peekedPreferredPort feed
// inferPreV4UiOrigin (foundation/origin-relay.ts), captured before port binding.
const hadStateBeforeBoot = existsSync(statePath);
const peekedPreferredPort = !RUNNING_IN_CONTAINER ? peekPreferredPort() : null;

// Resolve the preferred port by priority: explicit `--port` flag > `PORT` env > user setting
// > platform default (container = image contract port, desktop = the cold default in
// foundation/port-binding). Containerized deploys skip the user setting — inside a container
// the port is fixed by the image / `docker -p` mapping, so honoring a UI change there would
// be misleading.
function resolvePreferredPort(): number {
  if (portValue) {
    const cli = Number(portValue);
    if (cli > 0 && cli <= 65535) return cli;
  }
  if (process.env.PORT) {
    const envPort = Number(process.env.PORT);
    if (envPort > 0 && envPort <= 65535) return envPort;
  }
  if (peekedPreferredPort) return peekedPreferredPort;
  return defaultPreferredPort(RUNNING_IN_CONTAINER);
}

// Bind address: default to 127.0.0.1 so LAN devices cannot access the server by default.
// Containers require 0.0.0.0 for host port mapping. Users needing LAN access can opt in via
// --host 0.0.0.0 or RIKKAHUB_HOST.
function resolveBindHostname(): string {
  const hostIndex = Bun.argv.findIndex((arg) => arg === "--host");
  const hostEqualsArg = Bun.argv.find((arg) => arg.startsWith("--host="));
  const cli = hostEqualsArg?.split("=")[1] ?? (hostIndex >= 0 ? Bun.argv[hostIndex + 1] : undefined);
  if (cli) return cli;
  if (process.env.RIKKAHUB_HOST) return process.env.RIKKAHUB_HOST;
  if (RUNNING_IN_CONTAINER) return "0.0.0.0";
  return "127.0.0.1";
}

const bindHostname = resolveBindHostname();
// assertExposedBindRequiresAuth reads state.settings (access password) after bootstrap.

// UI consumer: Tauri shell passes --ui-shell, or portable mode opens a browser. Never enable
// origin relay for headless servers (--no-open) or --dev.
const willOpenBrowser = !args.has("--dev") && !args.has("--no-open");
const uiConsumer = args.has("--ui-shell") || willOpenBrowser;

// Origin allowlist: block cross-site requests from malicious web pages to localhost.
// Rules:
// - No Origin header -> allow (same-origin nav/EventSource, curl, Tauri native)
// - localhost / 127.0.0.1 / ::1 / tauri.localhost / tauri: -> allow (local UI, Vite dev, Tauri WebView)
// - Origin matches request Host -> allow (same-origin LAN IP access when --host is set)
// - Others -> 403. Protects /api (including WebSocket upgrades); static assets are stateless.
function isAllowedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  // Sandboxed iframes / file:// pages send "null"; always reject
  if (origin === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol === "tauri:") return true;
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHostname(host) || host === "tauri.localhost") return true;
  const requestHost = request.headers.get("host");
  if (requestHost && parsed.host.toLowerCase() === requestHost.trim().toLowerCase()) return true;
  return false;
}
const preferredPort = resolvePreferredPort();
// Try the preferred port first; on a port-unusable error walk upward. Containers don't walk — a
// port collision inside a container is unexpected, and silently hopping would hide a real problem.
const MAX_PORT_ATTEMPTS = RUNNING_IN_CONTAINER ? 1 : 20;
const lastWalkPort = Math.min(preferredPort + MAX_PORT_ATTEMPTS - 1, 65535);

// One Bun.serve instance per listen address (127.0.0.1 and ::1 for loopback; see foundation/port-binding).
// Use callback param `server` inside handlers so requestIP/upgrade/timeout target the receiving listener.
function serveOn(hostname: string, port: number) {
  return Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    // Default is 128 MB — way too small. Users have reported backup zips of 10+ GB
    // (months of conversations + image attachments). The streaming `data/import` path
    // never holds the full body in memory anyway (pipes request.body directly to disk),
    // so this just acts as a sanity-check ceiling against truly absurd uploads.
    maxRequestBodySize: 64 * 1024 * 1024 * 1024,
    async fetch(request, server) {
      server.timeout(request, 0);
      const url = new URL(request.url);
      try {
        if (url.pathname.startsWith("/api/") && !isAllowedOrigin(request)) {
          return error("Forbidden: cross-origin request blocked", 403);
        }
        // R1-1 startup gate: port is bound while bootstrap (load + migrations) runs in background.
        // Status endpoint is always reachable without auth for UI progress polling; other /api
        // routes return 503 until ready (except shutdown); static assets pass through.
        if (url.pathname === "/api/startup/status") {
          return json(getStartupStatus());
        }
        if (!isStartupReady() && url.pathname.startsWith("/api/") && url.pathname !== "/api/app/shutdown") {
          return error("Server is starting (loading data/migrating), please retry shortly", 503);
        }
        // Audit 8-2/1-1: graceful shutdown endpoint. On Windows, Tauri kill uses TerminateProcess
        // (skipping SIGTERM), so the shell POSTs here first to flush all state before terminating.
        // Loopback-only (before web auth; shell has no token, remote clients are blocked by IP).
        if (url.pathname === "/api/app/shutdown" && request.method === "POST") {
          // Batch 2 R5-1: reject requests carrying proxy forwarding headers (nginx/caddy reverse proxy
          // makes remote IP look like 127.0.0.1); Tauri shell connects directly without a proxy.
          const ip = server.requestIP(request)?.address ?? "";
          if (hasProxyForwardHeaders(request) || !isLoopbackAddress(ip)) {
            return error("Forbidden: shutdown is loopback-only", 403);
          }
          await flushAllStateBeforeExit();
          // Exit after response is sent; 100ms ensures 200 reaches the shell.
          setTimeout(() => {
            originRelay.stopAll();
            stopListeners(listeners);
            process.exit(0);
          }, 100);
          return json({ ok: true });
        }
        // Web auth (Phase 5.2): active only when an access password is configured. auth/token is
        // handled before auth check; all other /api/* routes require a valid token.
        if (url.pathname === "/api/auth/token" && request.method === "POST") {
          return await handleAuthTokenRequest(request);
        }
        // web-auth/status returns booleans only (no secrets); the exposure banner needs it without a token.
        if (url.pathname === "/api/web-auth/status" && request.method === "GET") {
          return handleWebAuthStatus();
        }
        if (url.pathname.startsWith("/api/") && !isWebAuthAuthorized(request, url)) {
          return error("Unauthorized", 401);
        }
        if (url.pathname === "/api/asr/realtime" && request.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const upgraded = server.upgrade(request, { data: { kind: "asr" } as any });
          return upgraded ? undefined : error("WebSocket upgrade failed", 400);
        }
        if (url.pathname.startsWith("/api/")) {
          // Loopback context flag: localhost-only endpoints (e.g. data/export/to-path) query net-context.
          markRequestNetworkContext(request, server.requestIP(request)?.address ?? "");
          return await routeApi(request, url);
        }
        // Origin relay landing check (side effects only for desktop-origin document requests; no-op otherwise).
        return await routeStatic(url, originRelay.noteDocumentLanding(request, url));
      } catch (err) {
        console.error(err);
        // 9-1: record in error center as well as returning 500.
        reportError("internal", "error", `API handler exception: ${url.pathname}`, err, "api_exception", { path: url.pathname });
        return error(err instanceof Error ? err.message : String(err), 500);
      }
    },
    websocket: {
      message(ws, data) {
        if ((ws.data as { kind?: string } | undefined)?.kind !== "asr") return;
        if (typeof data === "string") {
          // Batch 2 R5-6: catch JSON.parse errors so malformed frames don't spam uncaughtException;
          // silently drop invalid frames (valid clients only send start/stop JSON).
          let payload: { type?: string; providerId?: string };
          try {
            payload = JSON.parse(data || "{}") as { type?: string; providerId?: string };
          } catch {
            return;
          }
          if (payload.type === "start") startAsrRealtimeSession(ws, payload.providerId);
          if (payload.type === "stop") stopAsrRealtimeSession(ws);
          return;
        }
        const session = asrRealtimeSessions.get(ws);
        if (!session) return;
        const buffer = data instanceof ArrayBuffer
          ? data
          : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        sendAsrAudio(session, buffer);
      },
      close(ws) {
        if ((ws.data as { kind?: string } | undefined)?.kind === "asr") stopAsrRealtimeSession(ws);
      },
    },
  });
}

// Topic 10-1: try candidate ports in order, falling back to OS-assigned ephemeral port for non-container
// deployments so port conflicts never deadlock startup. Containers do not retry/fallback (port is fixed by -p).
// Issue #62: loopback binds both 127.0.0.1 and ::1 as a unit per candidate port.
const listenHostnames = resolveListenHostnames(bindHostname);
const bound = bindFirstUsable(
  planBindAttempts({ preferredPort, walk: MAX_PORT_ATTEMPTS, osAssignedFallback: !RUNNING_IN_CONTAINER, hostnames: listenHostnames }),
  serveOn,
  (failure, next) => {
    const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
    if (failure.attempt.port === preferredPort && next && next.port !== 0) {
      console.warn(`[startup] Port ${preferredPort} unusable on ${failure.hostname} (${reason}), trying alternatives up to ${lastWalkPort}...`);
    } else if (failure.attempt.port !== 0 && next?.port === 0) {
      console.warn(`[startup] Ports ${preferredPort}-${failure.attempt.port} all unusable; falling back to an OS-assigned random port.`);
    } else if (failure.attempt.port === 0 && next) {
      console.warn(`[startup] OS-assigned port ${failure.port} unusable on ${failure.hostname}; retrying.`);
    }
  },
);
if (!bound.ok) {
  const { failure } = bound;
  const reason = failure.error instanceof Error ? failure.error.message : String(failure.error);
  // R1-4: emit shell-parsed RIKKAHUB_FATAL marker with real cause. D6: containers use a fixed single port
  // with no retry; direct users to check container processes or adjust docker -p host mapping.
  if (bound.kind === "exhausted" && RUNNING_IN_CONTAINER) {
    abortStartup(
      2,
      `Container port ${preferredPort} is in use (fixed container port, no retry). Check for other processes inside the container; to change the host port, use docker run -p <host-port>:${preferredPort}.`,
    );
  }
  // Non-port error, or non-container deployment failed even OS ephemeral port fallback.
  abortStartup(
    1,
    `Local server failed to start on port ${failure.port === 0 ? "(OS-assigned)" : failure.port}: ${reason}`,
    `Failed to start on port ${failure.port} (${failure.hostname}): ${reason}`,
  );
}
const { listeners, port } = bound;
const servedHostnames = bound.attempt.hostnames;
if (servedHostnames.length < listenHostnames.length) {
  console.warn(
    `[startup] Could not pair ${listenHostnames.slice(servedHostnames.length).join(", ")} with an OS-assigned port; serving ${servedHostnames.join(", ")} only.`,
  );
}

// UI origin relay (issue #62 default port change; see foundation/origin-relay.ts & api/origin-relay.ts).
// Any failure degrades to a one-time UI state reset without affecting startup.
const currentOrigin = uiOrigin(port);
const recordedUiOrigin = readUiOriginRecord(uiOriginRecordPath);
const originRelay = createOriginRelayApi({ recordPath: uiOriginRecordPath, currentOrigin, recordedOrigin: recordedUiOrigin });
const relayPlan = planOriginRelay({
  recordedOrigin: recordedUiOrigin,
  currentOrigin,
  uiConsumer,
  loopbackIntent: isLoopbackHostname(bindHostname),
  inContainer: RUNNING_IN_CONTAINER,
  hadStateBeforeBoot,
  peekedPreferredPort,
});
const relaySession = relayPlan.kind === "relay" ? originRelay.startSession(relayPlan.fromOrigin) : null;
if (relayPlan.kind === "relay") {
  if (relaySession) {
    console.log(`[startup] UI origin relay armed: ${relayPlan.fromOrigin} -> ${currentOrigin}`);
  } else {
    // Old port is occupied by another process -> abandon relay; old origin UI state resets once.
    console.warn(`[startup] origin relay skipped: ${relayPlan.fromOrigin} unusable`);
  }
}

// Machine-readable markers parsed by the Tauri shell (src-tauri/src/lib.rs): UI_ORIGIN = final UI
// URL; UI_ENTRY = initial entry URL (relay page on old origin when relaying, else UI_ORIGIN root).
// Fixed order: UI_* first, RIKKAHUB_PORT last (e2e helpers & graceful shutdown depend on it).
setActualServingPort(port);
bootMilestone("port_bound", `port=${port} hosts=${servedHostnames.join(",")}${relaySession ? ` relay=${relaySession.fromOrigin}` : ""}`);
console.log(`RIKKAHUB_UI_ORIGIN:${currentOrigin}`);
console.log(`RIKKAHUB_UI_ENTRY:${relaySession ? relaySession.entryUrl : `${currentOrigin}/`}`);
console.log(`RIKKAHUB_PORT:${port}`);

console.log(`RikkaHub PC server running at ${uiOrigin(port)} (listening on ${servedHostnames.join(", ")})`);
console.log(`Data directory: ${dataDir}`);
// [LEGACY-MIGRATION: pre-v4-ui-origin] One-time notice when using the new default port instead of 8080,
// guiding non-Docker self-hosted users with bookmarks/reverse proxies anchored to 8080 (§13.11).
if (!RUNNING_IN_CONTAINER && !portValue && !process.env.PORT && peekedPreferredPort === null && port !== 8080) {
  console.log(
    `[startup] Default port changed from 8080 to ${DESKTOP_DEFAULT_PORT}; to keep 8080, pass --port 8080 / PORT=8080, or set 8080 in Settings -> Network -> Port & Requests. Docker deployments are unaffected (fixed 8080).`,
  );
}

// R1-1: run bootstrap (state load + one-time migrations) async after emitting the port marker
// so heavy migrations don't trip the shell's 20s readiness timeout. /api returns 503 until ready.
// On failure, keep process alive in failed state so UI can display the cause.
void (async () => {
  try {
    await bootstrap();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    emitStartupFatal(1, `State load/migration failed: ${message}`);
    console.error("[startup] bootstrap failed, /api remains 503:", err);
    reportError("internal", "error", "Startup bootstrap failed; app is unavailable and will retry on restart", err, "startup_failed");
    markStartupFailed(message);
    return;
  }
  // Refuse non-loopback binds without a web password before becoming ready.
  // Loopback desktop defaults (127.0.0.1) keep working without auth.
  try {
    assertExposedBindRequiresAuth(bindHostname);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reportError("internal", "error", message, err, "exposed_bind_without_auth");
    markStartupFailed(message);
    abortStartup(4, message);
  }
  markStartupReady();
  bootMilestone("bootstrap_complete");
  // R1 forensics: triage leftover server.log from previous unclean exit:
  //   abnormal (startup abort / runtime error) -> surface warn in error center;
  //   external (all milestones done, no errors -> OS shutdown / force kill) -> keep silently.
  // Both are cleared on the next clean exit.
  const previousCrash = readPreviousCrashLog();
  if (previousCrash?.level === "abnormal") {
    reportError(
      "internal",
      "warn",
      "The app did not exit cleanly last time (possible crash or forced termination). See <dataDir>/logs/server.log for diagnostics.",
      undefined,
      "previous_unclean_exit",
    );
  }
  // R1-13: background data-dir hygiene (old corrupt files, stale installers, fossil snapshots, orphan stats).
  void runDataDirHygiene();
  // Lazy-load models.dev catalog (for context window display). Fire-and-forget;
  // backfills official model display names for bare-id rows (idempotent; see display-names.ts).
  void loadModelsDev().then(() => backfillModelDisplayNames(modelsDevCache));
  console.log("Press Ctrl+C to stop RikkaHub PC.");

  // Start anonymous analytics (DAU tracking).  Fire-and-forget — a failed ping
  // must never block or crash the server.  The endpoint resolves to a Cloudflare
  // Worker that stores only an anonymous device UUID + date + version.
  startAnalytics();
})();

let shutdownStarted = false;

/** Audit 1-1/8-11/2-0b: full pre-shutdown flush chain, shared by signals and /api/app/shutdown.
 *  Idempotent. Order: state.json -> live DB dirty rows -> full reconcile of generating chats ->
 *  WAL checkpoint (TRUNCATE). */
async function flushAllStateBeforeExit(): Promise<void> {
  if (shutdownStarted) return;
  shutdownStarted = true;
  // R1-1: if not ready, state was never loaded and /api stayed 503; nothing to flush — release lock and exit.
  if (!isStartupReady()) {
    releaseDataDirLock();
    bootCleanExit(); // R1 forensics: clean exit before ready is normal; remove pending.
    return;
  }
  try {
    saveState();
    await flushSaveState();
  } catch (err) {
    console.warn("[shutdown] state.json flush failed", err);
  }
  try {
    flushConvDirtyNow();
    // Audit 2-0b: full reconcile for active generating conversations (incremental flush only writes
    // dirty nodes; structural changes need persistConversation).
    for (const convId of generating.keys()) {
      const conv = getConversation(convId);
      if (conv) persistConversation(conv);
    }
    checkpointConversationsDb();
  } catch (err) {
    console.warn("[conv-db] shutdown DB flush failed", err);
  }
  // 1-5: release dataDir lock after all flushes complete.
  releaseDataDirLock();
  // R1 forensics: clean exit — remove current pending and any leftover server.log before process exit.
  bootCleanExit();
}

async function shutdown() {
  originRelay.stopAll();
  stopListeners(listeners);
  // Clean up leftover workspace bash subprocesses (M1-5): detached process groups would otherwise become orphans.
  killTrackedDetachedChildren();
  await flushAllStateBeforeExit();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
// SIGHUP: Windows terminal close (CTRL_CLOSE_EVENT -> SIGHUP, ~5s grace) and Unix hangup.
process.on("SIGHUP", shutdown);

if (willOpenBrowser) {
  const opener = process.platform === "win32" ? "cmd" : "sh";
  // When relay is active, open the old origin's relay page first; otherwise open the final URL directly.
  const target = relaySession ? relaySession.entryUrl : uiOrigin(port);
  const command = process.platform === "win32"
    ? ["/c", "start", target]
    : ["-c", `open ${target} || xdg-open ${target}`];
  Bun.spawn([opener, ...command], { stdout: "ignore", stderr: "ignore" });
}

