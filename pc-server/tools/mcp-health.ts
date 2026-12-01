// tools/mcp-health.ts — MCP connection health: failure classification (model-readable diagnostics) + Health Supervisor (background probe/reconnect).
//
// Single source of truth = McpHealthDiagnosis. One diagnosis, two renderers:
//   Renderer A (model): format.ts renders structured diagnostics into tool_result (decision 4).
//   Renderer B (UI): supervisor state pushed via /api/events to settings/extensions/mcp.tsx (decision 1).
//
// Rules:
//   - Health state is in-memory runtime data: never persisted, never in settings/backups (like state.logs;
//     restart = clean idle probe). Writing to settings would rewrite state.json on every probe.
//   - Pushes via existing /api/events (event mcp_health); do not open a new persistent SSE endpoint
//     (connection budget rule, sse.ts:101).
//   - Layered over lazy handshake: probes reuse real tools/list (no optional ping dependency),
//     and successful reconnect warms the MCP session cache for the next real call.

import { isRecord } from "../foundation/utils";
import type { JsonValue } from "../foundation/types";
import { mcpJsonRpc } from "./mcp";
import { broadcastMcpHealth } from "../api/sse";

// ---------------------------------------------------------------------------
// Failure classification (decision 4: turn raw errors into machine-readable diagnoses)
// ---------------------------------------------------------------------------

export type McpFailureKind =
  | "network_transient"   // network jitter/timeout — model may retry
  | "auth_expired"        // auth expired/unauthorized — requires user re-auth
  | "server_unavailable"  // server persistently unavailable (reconnect limit reached) — switch tool
  | "config_error"        // config error (invalid URL, etc.) — user must fix config
  | "unknown";

export interface McpFailureClassification {
  kind: McpFailureKind;
  /** Whether the model can self-recover (retry/switch). Always false for auth_expired / config_error. */
  retryable: boolean;
  /** Machine-readable recommended action for the model. */
  action: "retry_with_backoff" | "inform_user_reauthorize" | "try_alternative_tool" | "inform_user_fix_config" | "inform_user";
}

/** Normalize an exception into a failure classification. Message scanning aligns with Android
 *  needsAuthorization / looksUnauthorized, focused on self-recoverability. */
export function classifyMcpFailure(err: unknown): McpFailureClassification {
  const message = collectMessage(err).toLowerCase();

  // Auth expired: 401 / invalid_token / unauthorized. Model cannot recover; user must re-authorize.
  if (
    message.includes("401") ||
    message.includes("unauthorized") ||
    message.includes("invalid_token") ||
    message.includes("invalid access token") ||
    message.includes("missing or invalid") && message.includes("token")
  ) {
    return { kind: "auth_expired", retryable: false, action: "inform_user_reauthorize" };
  }

  // Config error: invalid or missing server URL. Retrying is pointless; user must fix config.
  if (message.includes("must be http") || message.includes("url") && (message.includes("invalid") || message.includes("为空") || message.includes("非法"))) {
    return { kind: "config_error", retryable: false, action: "inform_user_fix_config" };
  }

  // Network transient: timeout / connection reset / refused / DNS. Self-recoverable.
  if (
    message.includes("timed out") || message.includes("timeout") ||
    message.includes("econnreset") || message.includes("econnrefused") ||
    message.includes("etimedout") || message.includes("enotfound") ||
    message.includes("socket") || message.includes("network") ||
    message.includes("fetch failed") || message.includes("connection")
  ) {
    return { kind: "network_transient", retryable: true, action: "retry_with_backoff" };
  }

  // HTTP 5xx: server-side error, possibly transient. Mark retryable and let backoff handle it.
  if (/\b5\d\d\b/.test(message)) {
    return { kind: "network_transient", retryable: true, action: "retry_with_backoff" };
  }

  return { kind: "unknown", retryable: true, action: "try_alternative_tool" };
}

function collectMessage(err: unknown): string {
  if (err instanceof Error) {
    const parts: string[] = [err.message];
    let cause: unknown = err.cause;
    let depth = 0;
    while (cause instanceof Error && depth < 5) {
      parts.push(cause.message);
      cause = cause.cause;
      depth += 1;
    }
    return parts.join(" ");
  }
  return String(err);
}

// ---------------------------------------------------------------------------
// Structured diagnostic feedback (decision 4: model-side rendering)
// ---------------------------------------------------------------------------

/** Get server display name (for diagnostics, fault-tolerant). */
function serverNameOf(server: Record<string, JsonValue> | null, toolName: string): string {
  if (!server) return toolName;
  const common = isRecord(server.commonOptions) ? server.commonOptions : {};
  const name = String(common.name ?? "").trim();
  return name || toolName;
}

/** Render an MCP call failure as a machine-readable structured diagnostic Error (for tool_result).
 *  Format: single-line header (kind/retryable/action) + trailing cause with raw details.
 *  Prevents models from retrying unrecoverable failures (e.g. expired auth).
 *  Frontend failure cards parse the MCP_TOOL_FAILURE prefix to restore structured fields. */
export function mcpToolFailureError(
  server: Record<string, JsonValue> | null,
  toolName: string,
  err: unknown,
): Error {
  const cls = classifyMcpFailure(err);
  const serverName = serverNameOf(server, toolName);
  const cause = collectMessage(err).trim() || "unknown error";
  const text =
    `MCP_TOOL_FAILURE server=${JSON.stringify(serverName)} kind=${cls.kind} ` +
    `retryable=${cls.retryable} action=${cls.action}\ncause=${JSON.stringify(cause.slice(0, 500))}`;
  return new Error(text);
}

// ---------------------------------------------------------------------------
// Health Supervisor (decisions 1 & 3: background probe / active reconnect)
// ---------------------------------------------------------------------------

/** Health snapshot for one MCP server (sole source for UI status indicator; matches McpHealthEntryDto). */
export type McpHealthEntry =
  | { status: "ready" }
  | { status: "reconnecting"; attempt: number; maxAttempts: number }
  | { status: "failed"; kind: McpFailureKind; retryable: boolean; message: string; consecutiveFailures: number; checkedAt: number };

/** Snapshot pushed to frontend: only enabled servers selected by at least one assistant (idle servers excluded). */
export type McpHealthSnapshot = Record<string, McpHealthEntry>;

/** Decision 1 probe gate: server is enabled AND selected by at least one assistant. Idle servers are never probed. */
export function isServerInUse(
  server: Record<string, JsonValue>,
  assistants: ReadonlyArray<{ mcpServers?: JsonValue }>,
): boolean {
  const common = isRecord(server.commonOptions) ? server.commonOptions : {};
  if (common.enable === false) return false;
  const id = String(server.id ?? "");
  if (!id) return false;
  return assistants.some((a) => Array.isArray(a.mcpServers) && (a.mcpServers as JsonValue[]).map(String).includes(id));
}

const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 30_000;

interface ServerRuntime {
  entry: McpHealthEntry;
  consecutiveFailures: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  probing: boolean;
}

/** Dependencies injected into Supervisor (wired in bootstrap to avoid tools -> persistence/api cycles). */
export interface McpHealthDeps {
  getServers: () => Array<Record<string, JsonValue>>;
  getAssistants: () => ReadonlyArray<{ mcpServers?: JsonValue }>;
  /** Probe runner: defaults to real tools/list; stubbed in tests. Resolves = healthy; throws = unhealthy. */
  probe: (server: Record<string, JsonValue>) => Promise<unknown>;
}

/** Background probe + active reconnect Supervisor.
 *  - Engine-agnostic: tracks server connectivity independently of which engine uses it.
 *    Started once in bootstrap, reconciles on config changes; all engines inherit via executeToolCall.
 *  - Preserves lazy handshake: probes use tools/list; reconnects with exponential backoff (1s->30s, 5 tries).
 *  - Connection budget: probes one server at a time, capped backoff, idle servers skipped. */
export class McpHealthSupervisor {
  private readonly runtimes = new Map<string, ServerRuntime>();
  private readonly deps: McpHealthDeps;
  private disposed = false;

  constructor(deps: McpHealthDeps) {
    this.deps = deps;
  }

  /** Current snapshot (shared by /api/events initial frame and delta broadcasts). */
  snapshot(): McpHealthSnapshot {
    const out: McpHealthSnapshot = {};
    for (const [id, rt] of this.runtimes) out[id] = rt.entry;
    return out;
  }

  /** Decision 1: whether a server should currently be probed. */
  private inUse(server: Record<string, JsonValue>): boolean {
    return isServerInUse(server, this.deps.getAssistants());
  }

  /** Reconcile on config change: probe newly active servers, clear state for removed/idle ones. */
  reconcile(): void {
    if (this.disposed) return;
    const servers = this.deps.getServers();
    const inUseIds = new Set(servers.filter((s) => this.inUse(s)).map((s) => String(s.id ?? "")));

    // Remove servers no longer in use (disabled/unselected/deleted) so no orphans remain.
    for (const [id, rt] of this.runtimes) {
      if (!inUseIds.has(id)) {
        if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
        this.runtimes.delete(id);
      }
    }
    // Newly in-use servers: register and probe immediately.
    for (const server of servers) {
      const id = String(server.id ?? "");
      if (!inUseIds.has(id) || this.runtimes.has(id)) continue;
      this.runtimes.set(id, {
        entry: { status: "reconnecting", attempt: 0, maxAttempts: MAX_RECONNECT_ATTEMPTS },
        consecutiveFailures: 0,
        reconnectTimer: null,
        probing: false,
      });
      void this.probe(server);
    }
    broadcastMcpHealth();
  }

  /** Probe one server (probing guard prevents re-entry). */
  private async probe(server: Record<string, JsonValue>): Promise<void> {
    const id = String(server.id ?? "");
    const rt = this.runtimes.get(id);
    if (!rt || rt.probing || this.disposed) return;
    rt.probing = true;
    try {
      await this.deps.probe(server);
      // Success: reset failure count, mark ready, cancel any pending reconnect.
      rt.consecutiveFailures = 0;
      if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
      rt.entry = { status: "ready" };
      broadcastMcpHealth();
    } catch (err) {
      this.onProbeFailure(server, rt, err);
    } finally {
      rt.probing = false;
    }
  }

  private onProbeFailure(server: Record<string, JsonValue>, rt: ServerRuntime, err: unknown): void {
    rt.consecutiveFailures += 1;
    const cls = classifyMcpFailure(err);
    // auth/config errors are unrecoverable — mark failed immediately and stop reconnecting;
    // others reconnect with exponential backoff until limit -> failed(server_unavailable).
    const fatal = cls.kind === "auth_expired" || cls.kind === "config_error";
    const exhausted = rt.consecutiveFailures >= MAX_RECONNECT_ATTEMPTS;
    if (fatal || exhausted) {
      const kind: McpFailureKind = fatal ? cls.kind : "server_unavailable";
      rt.entry = {
        status: "failed",
        kind,
        retryable: cls.retryable && !fatal,
        message: collectMessage(err).slice(0, 300),
        consecutiveFailures: rt.consecutiveFailures,
        checkedAt: Date.now(),
      };
      if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
      broadcastMcpHealth();
      return;
    }
    // Backoff reconnect: 1s/2s/4s/8s/16s (capped at 30s).
    const attempt = rt.consecutiveFailures;
    rt.entry = { status: "reconnecting", attempt, maxAttempts: MAX_RECONNECT_ATTEMPTS };
    broadcastMcpHealth();
    const delay = Math.min(BASE_RECONNECT_DELAY_MS * 2 ** (attempt - 1), MAX_RECONNECT_DELAY_MS);
    if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = null;
      if (this.disposed) return;
      // Re-read latest config before reconnecting (may have been edited/disabled).
      const fresh = this.deps.getServers().find((s) => String(s.id ?? "") === String(server.id ?? ""));
      if (fresh && this.inUse(fresh)) void this.probe(fresh);
    }, delay);
  }

  /** Manual reconnect trigger (settings "Reconnect" button): reset failures and probe now. */
  retryNow(serverId: string): void {
    const server = this.deps.getServers().find((s) => String(s.id ?? "") === serverId);
    if (!server || !this.inUse(server)) return;
    let rt = this.runtimes.get(serverId);
    if (!rt) {
      rt = { entry: { status: "reconnecting", attempt: 0, maxAttempts: MAX_RECONNECT_ATTEMPTS }, consecutiveFailures: 0, reconnectTimer: null, probing: false };
      this.runtimes.set(serverId, rt);
    }
    rt.consecutiveFailures = 0;
    if (rt.reconnectTimer) { clearTimeout(rt.reconnectTimer); rt.reconnectTimer = null; }
    rt.entry = { status: "reconnecting", attempt: 0, maxAttempts: MAX_RECONNECT_ATTEMPTS };
    broadcastMcpHealth();
    void this.probe(server);
  }

  dispose(): void {
    this.disposed = true;
    for (const rt of this.runtimes.values()) {
      if (rt.reconnectTimer) clearTimeout(rt.reconnectTimer);
    }
    this.runtimes.clear();
  }
}

/** Default probe runner: real tools/list (one-shot JSON-RPC with lazy re-handshake). */
export const defaultMcpProbe: McpHealthDeps["probe"] = (server) => mcpJsonRpc(server, "tools/list");

// ---------------------------------------------------------------------------
// Process-level singleton + startup wiring (engine-agnostic, started once in bootstrap)
// ---------------------------------------------------------------------------

let singleton: McpHealthSupervisor | null = null;

/** Called once in bootstrap: instantiate Supervisor and reconcile immediately.
 *  Engine-agnostic — all engines inherit health tracking via executeToolCall. */
export function startMcpHealthSupervisor(deps: Omit<McpHealthDeps, "probe"> & { probe?: McpHealthDeps["probe"] }): McpHealthSupervisor {
  if (singleton) return singleton;
  singleton = new McpHealthSupervisor({ probe: defaultMcpProbe, ...deps });
  singleton.reconcile();
  return singleton;
}

/** Called on config change (after updateSettings): re-evaluate probed set. */
export function reconcileMcpHealth(): void {
  singleton?.reconcile();
}

/** Frontend "Reconnect" button handler. */
export function retryMcpServerNow(serverId: string): void {
  singleton?.retryNow(serverId);
}

/** Test helper: reset singleton to avoid timer leaks across tests. */
export function __resetMcpHealthForTest(): void {
  singleton?.dispose();
  singleton = null;
}
