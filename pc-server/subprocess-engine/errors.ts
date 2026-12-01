// subprocess-engine/errors.ts — Subprocess engine error classification (T4 skeleton).
//
// Same philosophy as proxy classifyProxyError (foundation/net.ts): dead subprocess = report error for user action,
// never silently downgrade or retry directly. Structured classification feeds the error center (reportError code/params,
// rendered by frontend locale) and gives adapters (dsh/codex/claude-code) consistent failure attribution.
// This module only classifies how the process exited, not engine-specific business errors (owned by adapters).

/** Subprocess termination category (error center attribution + adapter decision key). */
export type SubprocessExitKind =
  /** Executable not found (ENOENT) — engine not installed or not in PATH. */ | "spawn_not_found"
  /** Spawn denied (EPERM/EACCES) — blocked by antivirus or insufficient permissions. */ | "spawn_denied"
  /** Killed by signal at runtime (SIGKILL/SIGTERM, including OOM). */ | "killed_by_signal"
  /** Abnormal crash exit code (non-zero and not cleanly cancelled). */ | "crashed"
  /** Actively cancelled (killed by us, not a failure). */ | "cancelled"
  /** Clean exit (exitCode 0). */ | "clean_exit";

export interface SubprocessExitInfo {
  kind: SubprocessExitKind;
  /** Process exit code (null if killed by signal or failed to start). */
  exitCode: number | null;
  /** Fatal signal name (null if not killed by signal). */
  signal: NodeJS.Signals | null;
  /** Trailing stderr excerpt (truncated for error details; no sensitive data). */
  stderrTail: string;
  /** Whether cancelled by us (user abort / timeout kill). */
  cancelled: boolean;
}

/** Classify startup error (when spawn fails): infer from errno. */
export function classifySpawnError(err: unknown): SubprocessExitKind {
  const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "";
  if (code === "ENOENT") return "spawn_not_found";
  if (code === "EPERM" || code === "EACCES") return "spawn_denied";
  return "crashed";
}

/** Runtime exit classification: signal > cancelled > non-zero exit > clean exit.
 *  cancelled is set by process.ts before killing — our SIGTERM should not be classified as a crash. */
export function classifyExit(opts: {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  cancelled: boolean;
  stderrTail?: string;
}): SubprocessExitInfo {
  const { exitCode, signal, cancelled, stderrTail = "" } = opts;
  let kind: SubprocessExitKind;
  if (cancelled) kind = "cancelled";
  else if (signal) kind = "killed_by_signal";
  else if (exitCode !== 0) kind = "crashed";
  else kind = "clean_exit";
  return { kind, exitCode, signal, stderrTail, cancelled };
}

/** One-line attribution for user/error center (actionable advice by kind).
 *  name: engine display name (dsh/codex/...), cmd: launch command (for ENOENT hint). */
export function describeExit(info: SubprocessExitInfo, name: string, cmd: string): string {
  switch (info.kind) {
    case "spawn_not_found":
      return `${name} engine is not installed or not in PATH (command not found: ${cmd}) — please install it and verify the executable is reachable.`;
    case "spawn_denied":
      return `${name} engine failed to start (permission denied / antivirus block) — check execute permissions or security software logs.`;
    case "killed_by_signal":
      return `${name} engine process terminated by signal (${info.signal ?? "unknown"}${info.signal === "SIGKILL" ? ", possibly OOM-killed by OS" : ""}).`;
    case "crashed":
      return `${name} engine exited abnormally (code ${info.exitCode ?? "?"})${info.stderrTail ? `: ${info.stderrTail}` : ""}.`;
    case "cancelled":
      return `${name} engine aborted.`;
    case "clean_exit":
      return `${name} engine exited.`;
  }
}
