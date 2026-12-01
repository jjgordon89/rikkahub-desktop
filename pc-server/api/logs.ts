// api/logs.ts — Request logs and statistics counters (addLog, stats normalization)
// Rule: responsible only for accumulating and normalizing state.logs / state.stats.

import type { RequestLog, RequestStats } from "../foundation/types";
import { id, isRecord } from "../foundation/utils";
import { scheduleThrottledSaveState, state } from "../persistence/json-store";

function classifyRequestGroup(kind: string, toolName: string): string {
  if (kind.startsWith("mcp:")) return "MCP request";
  if (kind.startsWith("search:") || kind.startsWith("tool:search") || kind.startsWith("tool:scrape") || toolName === "search_web" || toolName === "scrape_web") return "Search engine request";
  return "Model request";
}

export function defaultRequestStats(): RequestStats {
  return { totalRequests: 0, failedRequests: 0, byProvider: {}, byGroup: {} };
}

// Accumulate a single request log's counters into stats (used for both live updates and one-time legacy migration).
function bumpStatsCounters(stats: RequestStats, log: { ok: boolean; providerName: string; kind?: string; toolName?: string }): void {
  stats.totalRequests += 1;
  if (!log.ok) stats.failedRequests += 1;
  const prov = stats.byProvider[log.providerName] ?? { ok: 0, failed: 0 };
  if (log.ok) prov.ok += 1; else prov.failed += 1;
  stats.byProvider[log.providerName] = prov;
  const group = classifyRequestGroup(String(log.kind ?? ""), String(log.toolName ?? ""));
  const grp = stats.byGroup[group] ?? { ok: 0, failed: 0 };
  if (log.ok) grp.ok += 1; else grp.failed += 1;
  stats.byGroup[group] = grp;
}

// Legacy state.json files lack a stats field (stats were previously derived from persisted logs).
// On load, fold old logs into stats once so cumulative stats survive after logs become in-memory only.
// If stats already exists, reuse it directly without re-migrating (avoids double counting).
export function normalizeRequestStats(raw: unknown, legacyLogs: RequestLog[]): RequestStats {
  if (isRecord(raw) && (typeof raw.totalRequests === "number" || isRecord(raw.byProvider) || isRecord(raw.byGroup))) {
    const base = defaultRequestStats();
    base.totalRequests = typeof raw.totalRequests === "number" ? raw.totalRequests : 0;
    base.failedRequests = typeof raw.failedRequests === "number" ? raw.failedRequests : 0;
    if (isRecord(raw.byProvider)) {
      for (const [k, v] of Object.entries(raw.byProvider)) {
        if (isRecord(v) && typeof v.ok === "number" && typeof v.failed === "number") base.byProvider[k] = { ok: v.ok, failed: v.failed };
      }
    }
    if (isRecord(raw.byGroup)) {
      for (const [k, v] of Object.entries(raw.byGroup)) {
        if (isRecord(v) && typeof v.ok === "number" && typeof v.failed === "number") base.byGroup[k] = { ok: v.ok, failed: v.failed };
      }
    }
    return base;
  }
  const migrated = defaultRequestStats();
  for (const log of legacyLogs) bumpStatsCounters(migrated, log);
  return migrated;
}

// ── 6-1 Log sanitization ──────────────────────────────────────
// Callers pass real credentials in headers/URLs (search engines' Bearer/x-api-key,
// MCP custom headers, Google ?key=). Although logs are in-memory, /api/logs exposes
// them to the Web UI (screenshots, --host 0.0.0.0). Mask at addLog entry so plaintext
// never stays in memory, matching search's maskSearchKey rule (preserve prefix/suffix).

const SENSITIVE_HEADER_RE = /key|token|secret|auth|cookie|password/i;
const SENSITIVE_QUERY_RE = /^(key|api[_-]?key|token|access[_-]?token|auth|secret|password|sig|signature)$/i;

function maskSecret(value: string): string {
  const v = value.trim();
  if (v.length === 0) return "";
  if (v.length <= 4) return `${v[0]}***`;
  if (v.length <= 8) return `${v.slice(0, 2)}***${v.slice(-2)}`;
  return `${v.slice(0, 3)}***${v.slice(-3)}`;
}

/** Preserve Authorization scheme (Bearer/Basic/Token) and mask only the credential body. */
function maskHeaderValue(value: string): string {
  const m = value.match(/^(Bearer|Basic|Token)\s+(.+)$/i);
  if (m) return `${m[1]} ${maskSecret(m[2]!)}`;
  return maskSecret(value);
}

export function sanitizeLogHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SENSITIVE_HEADER_RE.test(name) ? maskHeaderValue(value) : value;
  }
  return out;
}

/** Mask sensitive query params and userinfo password in a URL; return invalid URLs as-is. */
export function sanitizeLogUrl(url: string): string {
  try {
    const u = new URL(url);
    let changed = false;
    for (const [name, value] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_RE.test(name) && value) {
        u.searchParams.set(name, maskSecret(value));
        changed = true;
      }
    }
    if (u.password) {
      u.password = "***";
      changed = true;
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

export function addLog(input: Omit<RequestLog, "id" | "at">) {
  bumpStatsCounters(state.stats, input);
  const entry: RequestLog = { id: id(), at: Date.now(), ...input, url: sanitizeLogUrl(input.url) };
  if (entry.requestHeaders) entry.requestHeaders = sanitizeLogHeaders(entry.requestHeaders);
  if (entry.responseHeaders) entry.responseHeaders = sanitizeLogHeaders(entry.responseHeaders);
  state.logs.unshift(entry);
  state.logs = state.logs.slice(0, 100);
  // R1-6: full state serialization on every request log amplifies IO (especially during rapid tool calls);
  // use throttled save since logs/counters tolerate second-level loss, matching streaming throttle semantics.
  scheduleThrottledSaveState();
}
