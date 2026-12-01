// observability/app-errors.ts — Unified error reporting channel (P2-1 Batch 1).
// Rule: errors are a cross-cutting concern owned solely here — catch sites must either call reportError or document why ignored.
// Does not depend on api/; SSE broadcast is injected by api/sse.ts via initAppErrorBroadcast
// (same pattern as working-set SSE guard, avoiding observability->api circular dependency).
// Sink: in-memory ring buffer of 200 entries (not persisted — clearing diagnostics on restart is fine and avoids bloating state.json)
// + console mirror (warn/error levels) + injected SSE broadcast.

import type { AppErrorDomain, AppErrorDto, AppErrorSeverity } from "../foundation/types/dto";
import { id } from "../foundation/utils";
import { bootNote } from "./boot-trace";

const RING_LIMIT = 200;
/** Storm coalescing window: same domain+message within window increments count without adding entries or re-broadcasting. */
const MERGE_WINDOW_MS = 30_000;

const ring: AppErrorDto[] = [];
let broadcastFn: ((entry: AppErrorDto) => void) | null = null;

/** Injected by api/sse.ts on startup to push new entries to subscribers over /api/events (app_error event). */
export function initAppErrorBroadcast(fn: (entry: AppErrorDto) => void): void {
  broadcastFn = fn;
}

function causeToDetail(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (cause instanceof Error) return cause.stack ?? cause.message;
  return String(cause);
}

/** Unified error reporting entry point. error=user must know, warn=noticeable degradation, info=error center only.
 *  code/params: frontend i18n key (settings:app_errors.codes.<code>) and interpolation params, rendered in current UI
 *  locale immediately on language switch; message serves as console mirror and missing-key fallback. */
export function reportError(
  domain: AppErrorDomain,
  severity: AppErrorSeverity,
  message: string,
  cause?: unknown,
  code?: string,
  params?: Record<string, string | number>,
): void {
  const now = Date.now();
  // Storm coalescing key: match by code+params when coded (different params = different error), otherwise full message
  const mergeKey = code ? `${code}:${JSON.stringify(params ?? {})}` : message;
  // Search from tail for most recent entry with same domain & source to coalesce (tail = newest, linear scan <= 200 items)
  for (let i = ring.length - 1; i >= 0; i--) {
    const entry = ring[i]!;
    const entryKey = entry.code ? `${entry.code}:${JSON.stringify(entry.params ?? {})}` : entry.message;
    if (entry.domain === domain && entryKey === mergeKey) {
      if (now - entry.at <= MERGE_WINDOW_MS) {
        entry.at = now;
        entry.count += 1;
        return;
      }
      break;
    }
  }
  const entry: AppErrorDto = {
    id: id(),
    at: now,
    count: 1,
    severity,
    domain,
    message,
    ...(code ? { code } : {}),
    ...(params ? { params } : {}),
    ...(causeToDetail(cause) !== undefined ? { detail: causeToDetail(cause) } : {}),
  };
  ring.push(entry);
  if (ring.length > RING_LIMIT) ring.splice(0, ring.length - RING_LIMIT);
  if (severity === "error") console.error(`[${domain}] ${message}`, cause ?? "");
  else if (severity === "warn") console.warn(`[${domain}] ${message}`, cause ?? "");
  try {
    broadcastFn?.(entry);
  } catch {
    // Broadcast failure must not poison the reporting path (otherwise one bad SSE client would make all reportError calls throw).
  }
}

/** Error center snapshot (newest to oldest). */
export function recentAppErrors(): AppErrorDto[] {
  return [...ring].reverse();
}

/** Clear entries (user manual clear in error center, and unit test isolation). */
export function clearAppErrors(): void {
  ring.length = 0;
}

/** Full audit 4-2 (P1): process-level safety net. When timer callbacks / fire-and-forget Promises / SSE periodic
 *  broadcasts throw to top-level, Bun exits by default — disconnecting all users in Docker/LAN deployments.
 *  Catch, report to error center + console, and keep running. Combines with local try/catch (e.g. 4-1 broadcastTo)
 *  for defense in depth: local guards on known hot paths, global net for unknowns. Idempotent: safe to call repeatedly. */
let safetyNetInstalled = false;
export function installProcessSafetyNet(): void {
  if (safetyNetInstalled) return;
  safetyNetInstalled = true;
  process.on("uncaughtException", (err) => {
    reportError("internal", "error", "Uncaught exception; process kept running by safety net", err, "uncaught_exception");
    // R1 forensics: JS safety net also logs a line (with stack) to pending — if this exception later kills the process, it appears in the crash log.
    bootNote("uncaughtException", err instanceof Error ? (err.stack ?? err.message) : String(err));
  });
  process.on("unhandledRejection", (reason) => {
    reportError("internal", "error", "Unhandled Promise rejection; process kept running by safety net", reason, "unhandled_rejection");
    bootNote("unhandledRejection", reason instanceof Error ? (reason.stack ?? reason.message) : String(reason));
  });
}
