// hooks/use-elapsed-since.ts — Shared elapsed-time timer hook.
//
// Single source of truth for elapsed timing (`resolveElapsedSeconds`): freeze when end
// timestamp is present; when absent, tick against `now` only if `live` is true. Orphaned
// messages missing an end timestamp return null (no display, no timer).
import * as React from "react";

import { serverNow } from "~/lib/utils";

/** Pure calculation (ms in, seconds out):
 *  - finishMs present -> frozen delta (minimum 1s).
 *  - finishMs absent + live -> live delta against nowMs (null while < 1s to avoid flashing "0s").
 *  - finishMs absent + !live -> null (unknown duration, not running). */
export function resolveElapsedSeconds(startMs: number, finishMs: number | null, live: boolean, nowMs: number): number | null {
  const end = finishMs ?? (live ? nowMs : null);
  if (end == null) return null;
  const seconds = Math.max(0, Math.round((end - startMs) / 1000));
  if (seconds <= 0) return finishMs != null ? 1 : null;
  return seconds;
}

/** Ticks every second while running (no finishedAt and live); freezes when finishedAt arrives;
 *  returns null with no timer when finishedAt is missing and !live. Defaults `live` to true. */
export function useElapsedSeconds(startIso: string | undefined, finishIso?: string | null, live = true): number | null {
  const finished = Boolean(finishIso);
  const [, forceTick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (!startIso || finished || !live) return;
    const timer = setInterval(forceTick, 1000);
    return () => clearInterval(timer);
  }, [startIso, finished, live]);
  if (!startIso) return null;
  const start = Date.parse(startIso);
  if (Number.isNaN(start)) return null;
  const finish = finishIso ? Date.parse(finishIso) : null;
  if (finish != null && Number.isNaN(finish)) return null;
  return resolveElapsedSeconds(start, finish, live, serverNow());
}

/** Per-tool-card elapsed time (metadata.toolStartedAt -> toolFinishedAt), falling back to
 *  message timestamps for legacy data. `live` combines message loading and pending approval
 *  state; streaming bash partial frames keep ticking until completion. */
export function useToolElapsedSeconds(
  tool: { metadata?: Record<string, unknown> | null },
  messageCreatedAt?: string,
  messageFinishedAt?: string | null,
  live = true,
): number | null {
  const meta = tool.metadata;
  const startedAt = typeof meta?.toolStartedAt === "string" ? meta.toolStartedAt : undefined;
  const finishedAt = typeof meta?.toolFinishedAt === "string" ? meta.toolFinishedAt : null;
  if (startedAt) return useElapsedSeconds(startedAt, finishedAt, live);
  return useElapsedSeconds(messageCreatedAt, messageFinishedAt ?? null, live);
}
