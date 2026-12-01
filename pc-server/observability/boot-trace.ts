// observability/boot-trace.ts — Startup/crash forensics black box (R1 forensics: silent backend exit).
//
// Design philosophy: logs are not a running journal, but a black box that only exists when something goes wrong. Never disturbs users —
// no "abnormal exit" popups; state is expressed via file lifecycle, visible only if the user inspects logs/
// or sees the warn entry in the error center.
//
// State machine (same "leftover = abnormal" pattern as Firefox sessionstore / Chrome exit_type):
//   - pending exists throughout the session: created at startup, recording session metadata + milestones. Filename includes pid
//     (server.boot.pending.{pid}.log) so multiple instances (dev + shell) do not overwrite each other; pid is
//     the liveness check — a pending file whose pid is still alive is a neighbor, not a corpse, and is never archived
//     (log issue 2 fix: previously a fixed filename caused a second instance to treat the first's live pending as a crash).
//   - Clean exit (SIGINT/SIGTERM/SIGHUP/shutdown endpoint): delete pending + delete any previous
//     server.log — "next normal start + clean exit clears the log".
//   - Leftover pending on next startup = previous unclean exit: archive to server.log with verdict & level:
//       abnormal — milestones incomplete, or runtime recorded uncaughtException/unhandledRejection/
//                  startupFatal: real failure, report warn in error center.
//       external — all milestones completed with no exceptions: terminated externally (OS shutdown/force quit/
//                  Task Manager), normal user action, archive silently without alerting (log issue 2: tray
//                  users closing to tray then shutting down were previously falsely alerted every boot).
//   Net effect: real crash -> server.log + alert; shutdown/force-quit -> silent archive, cleared on next clean exit.
//
// Why synchronous IO everywhere: segfaults/SIGKILL kill the process instantly and drop async writes; sync writes flush each step
// so even if the next step crashes, the last completed step is on disk. Only a few lines, negligible overhead.
//
// Privacy boundary: only process/version/milestone/error summaries; never conversation content, API keys, or message text.
//
// Testability: core is *In(logsDir) with injected dir (like instance-lock); production wraps global logsDir;
// unit tests inject mkdtemp dirs without touching real data.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { logsDir } from "../foundation/paths";

const PENDING_PREFIX = "server.boot.pending";
/** Legacy fixed filename (no pid). Upgrade compat: collected during scan and treated as dead since liveness cannot be checked. */
const LEGACY_PENDING_NAME = "server.boot.pending.log";
const LOG_NAME = "server.log";

/** Verdict level (machine-readable, written to server.log for routing on next startup):
 *  abnormal = real failure (alert); external = external termination (shutdown/force-quit, silent archive). */
export type CrashVerdictLevel = "abnormal" | "external";
const VERDICT_LEVEL_MARK = "# verdict-level:";

/** Startup milestone sequence (fixed order). Verdict finds the last completed item, pinpointing the crash window. */
const MILESTONES = [
  "process_started",
  "data_dir_lock_acquired",
  "port_bound",
  "bootstrap_complete",
] as const;
export type BootMilestone = (typeof MILESTONES)[number];

function isoNow(): string {
  return new Date().toISOString();
}

function pendingPathIn(dir: string, pid: number): string {
  return join(dir, `${PENDING_PREFIX}.${pid}.log`);
}

function logPathIn(dir: string): string {
  return join(dir, LOG_NAME);
}

/** Probe pid liveness (signal 0 checks existence without killing; EPERM = exists without permission, still alive). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

/** List all dead pending files in dir (excluding live instances), sorted by mtime ascending. */
function deadPendingFilesIn(dir: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((f) => f.startsWith(PENDING_PREFIX) && f.endsWith(".log"));
  } catch {
    return [];
  }
  const dead: string[] = [];
  for (const name of names) {
    const match = name.match(/^server\.boot\.pending\.(\d+)\.log$/);
    if (match && isPidAlive(Number(match[1]))) continue; // Neighbor instance is alive: not a corpse
    dead.push(name); // Includes legacy fixed name (no pid to check liveness, treated as dead — one-time cleanup after upgrade)
  }
  return dead.sort((a, b) => {
    try {
      return statSync(join(dir, a)).mtimeMs - statSync(join(dir, b)).mtimeMs;
    } catch {
      return 0;
    }
  });
}

function header(): string {
  return (
    [
      `# Rikkahub runtime trace — auto-deleted on clean exit; leftover means previous exit was unclean`,
      `Started: ${isoNow()}`,
      `pid: ${process.pid}`,
      `runtime: bun ${process.versions.bun ?? "?"} / ${process.platform} ${process.arch}`,
      ``,
      `Milestones:`,
    ].join("\n") + "\n"
  );
}

// ---------- Directory-injected core (pure, testable) ----------

/** Write pending header for a session (pid injectable for tests; defaults to current process). Returns success boolean. */
export function beginBootTraceIn(dir: string, pid: number = process.pid): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(pendingPathIn(dir, pid), header(), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** Append a line to pending (milestone / safety-net exception). Silently skips if file is missing (e.g. read-only disk). */
export function appendBootTraceIn(dir: string, line: string, pid: number = process.pid): void {
  try {
    appendFileSync(pendingPathIn(dir, pid), `  [${isoNow()}] ${line}\n`, "utf8");
  } catch {
    // Forensics is best-effort: disk write failures must never block startup/exit.
  }
}

/** Classify a dead pending file (verdict text + level). See file header state machine for criteria. */
function verdictOf(body: string): { text: string; level: CrashVerdictLevel } {
  const lastDone = lastReachedMilestone(body);
  const hasException = /\] (uncaughtException|unhandledRejection|startupFatal)[: ]/.test(body);
  if (lastDone === "bootstrap_complete" && !hasException) {
    return {
      level: "external",
      text: "Verdict: all milestones completed with no exceptions — previous session was terminated externally (OS shutdown/force-quit/Task Manager); archived silently.",
    };
  }
  if (lastDone === null) {
    return {
      level: "abnormal",
      text: "Verdict: no milestones reached — process terminated before first milestone (very early: runtime load / antivirus block).",
    };
  }
  return {
    level: "abnormal",
    text: `Verdict: last completed "${lastDone}"${hasException ? " (with runtime exception recorded)" : ""} — previous session ended abnormally between this step and the next.`,
  };
}

/**
 * Archive leftover dead pending files (unclean exit) to server.log with verdict and machine-readable level,
 * then delete the dead pending files. Multiple corpses are merged chronologically with the highest severity (any
 * abnormal -> abnormal). Live instances' pending files are never touched. Returns whether anything was archived.
 */
export function capturePreviousBootTraceIn(dir: string): boolean {
  try {
    const dead = deadPendingFilesIn(dir);
    if (!dead.length) return false;
    const sections: string[] = [];
    let worst: CrashVerdictLevel = "external";
    for (const name of dead) {
      let body = "";
      try {
        body = readFileSync(join(dir, name), "utf8");
      } catch {
        body = "# Failed to read previous session trace file (possibly corrupted)";
      }
      const verdict = verdictOf(body);
      if (verdict.level === "abnormal") worst = "abnormal";
      sections.push(`${body.trimEnd()}\n\n${verdict.text}`);
      rmSync(join(dir, name), { force: true });
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(logPathIn(dir), `${sections.join("\n\n---\n\n")}\n\n${VERDICT_LEVEL_MARK} ${worst}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

function lastReachedMilestone(pendingBody: string): string | null {
  let found: string | null = null;
  for (const m of MILESTONES) {
    if (pendingBody.includes(`] ${m}`)) found = m;
  }
  return found;
}

export type PreviousCrashLog = { content: string; level: CrashVerdictLevel };

/** Read previous crash archive (server.log); returns null if absent. level routes startup handling: abnormal warns,
 *  external archives silently. Legacy files without a level line default to abnormal (conservative). */
export function readPreviousCrashLogIn(dir: string): PreviousCrashLog | null {
  try {
    const p = logPathIn(dir);
    if (!existsSync(p)) return null;
    const content = readFileSync(p, "utf8");
    const level: CrashVerdictLevel = content.includes(`${VERDICT_LEVEL_MARK} external`) ? "external" : "abnormal";
    return { content, level };
  } catch {
    return null;
  }
}

/**
 * Called on clean exit: delete current pending (+ legacy fixed-name leftover) and previous server.log.
 * The latter clears any archive left by a prior shutdown/force-quit on the next clean exit.
 * Only deletes own pid's pending file: concurrent neighbor instances manage their own.
 */
export function cleanExitIn(dir: string, pid: number = process.pid): void {
  try {
    rmSync(pendingPathIn(dir, pid), { force: true });
  } catch {
    // Deletion failure (locked/permissions) is harmless — next capturePrevious will archive it.
  }
  try {
    rmSync(join(dir, LEGACY_PENDING_NAME), { force: true });
  } catch {
    // Same as above.
  }
  try {
    rmSync(logPathIn(dir), { force: true });
  } catch {
    // Same as above, harmless.
  }
}

// ---------- Production wrappers (global logsDir) ----------

let sessionActive = false;

/** Called at earliest startup: archive previous crash leftover (if any), then open pending for this session. */
export function bootTraceStartup(): void {
  capturePreviousBootTraceIn(logsDir);
  sessionActive = beginBootTraceIn(logsDir);
}

export function bootMilestone(milestone: BootMilestone, extra?: string): void {
  if (!sessionActive) return;
  appendBootTraceIn(logsDir, `${milestone}${extra ? ` — ${extra}` : ""}`);
}

/** Record a JS safety-net exception (uncaughtException/unhandledRejection) with stack trace. */
export function bootNote(kind: string, detail: string): void {
  if (!sessionActive) return;
  appendBootTraceIn(logsDir, `${kind}: ${detail}`);
}

/** Called on clean exit: delete pending + previous server.log. Idempotent. */
export function bootCleanExit(): void {
  sessionActive = false;
  cleanExitIn(logsDir);
}

/** Read by error center on startup: previous crash archive (null = clean exit). level determines alerting. */
export function readPreviousCrashLog(): PreviousCrashLog | null {
  return readPreviousCrashLogIn(logsDir);
}
