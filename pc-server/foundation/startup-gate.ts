// foundation/startup-gate.ts — Startup readiness gate (Audit R1-1).
// Server binds port first and runs bootstrap/migrations asynchronously while /api returns 503;
// frontend polls /api/startup/status for progress or failure reason.

export interface StartupStatus {
  ready: boolean;
  /** Uncaught bootstrap error (unexpected failure outside handled migration fallbacks). */
  failed: boolean;
  /** Phase key (localized on frontend): starting | load-state | migrate-conversations | file-dedup | finalize | ready */
  phase: string;
  /** Both current and total are 0 when the phase has no item count. */
  current: number;
  total: number;
  /** User-readable error message when state is failed. */
  error: string;
}

const status: StartupStatus = { ready: false, failed: false, phase: "starting", current: 0, total: 0, error: "" };

export function setStartupPhase(phase: string, current = 0, total = 0): void {
  if (status.ready || status.failed) return;
  status.phase = phase;
  status.current = current;
  status.total = total;
}

export function markStartupReady(): void {
  status.ready = true;
  status.failed = false;
  status.phase = "ready";
  status.current = 0;
  status.total = 0;
  status.error = "";
}

export function markStartupFailed(message: string): void {
  if (status.ready) return;
  status.failed = true;
  status.error = message;
}

export function isStartupReady(): boolean {
  return status.ready;
}

export function getStartupStatus(): StartupStatus {
  return { ...status };
}

/** Test-only: reset module singleton state between test cases. */
export function resetStartupGateForTests(): void {
  status.ready = false;
  status.failed = false;
  status.phase = "starting";
  status.current = 0;
  status.total = 0;
  status.error = "";
}
