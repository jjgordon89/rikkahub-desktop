// R1 forensics: boot-trace startup/crash black box ("leftover = abnormal exit" state machine).
// Log issue 2 extensions: pid liveness (multi-instance isolation) + verdict levels (abnormal alert / external silent archive).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendBootTraceIn,
  beginBootTraceIn,
  capturePreviousBootTraceIn,
  cleanExitIn,
  readPreviousCrashLogIn,
} from "./boot-trace";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rikka-boot-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Guaranteed dead pid: 2^30 exceeds real pid range on all platforms; kill(pid,0) reliably returns ESRCH. */
const DEAD_PID = 1 << 30;
const DEAD_PID_2 = (1 << 30) + 1;

const PENDING = (pid: number) => join(dir, `server.boot.pending.${pid}.log`);
const LEGACY_PENDING = () => join(dir, "server.boot.pending.log");
const LOG = () => join(dir, "server.log");

/** Simulate a session up to given milestones. Leaves pending file on disk (session in progress). */
function startSession(milestones: string[], pid: number = DEAD_PID): void {
  capturePreviousBootTraceIn(dir); // Earliest startup: archive previous leftover if any
  beginBootTraceIn(dir, pid);
  for (const m of milestones) appendBootTraceIn(dir, m, pid);
}

describe("boot-trace forensics black box", () => {
  test("normal path: startup -> clean exit -> leaves no files", () => {
    startSession(["process_started", "data_dir_lock_acquired", "port_bound", "bootstrap_complete"], DEAD_PID);
    expect(existsSync(PENDING(DEAD_PID))).toBe(true); // pending exists while session is active

    cleanExitIn(dir, DEAD_PID); // Clean exit
    expect(existsSync(PENDING(DEAD_PID))).toBe(false);
    expect(existsSync(LOG())).toBe(false);

    // Next startup: no leftover, capture does not archive
    expect(capturePreviousBootTraceIn(dir)).toBe(false);
    expect(readPreviousCrashLogIn(dir)).toBeNull();
  });

  test("startup crash (issue1): leftover pending -> archived with verdict window and level abnormal", () => {
    // Previous run: only reached second milestone before process vanished (no cleanExitIn)
    startSession(["process_started", "data_dir_lock_acquired"]);

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    expect(existsSync(PENDING(DEAD_PID))).toBe(false); // Old pending archived and removed
    const log = readPreviousCrashLogIn(dir);
    expect(log).not.toBeNull();
    expect(log!.content).toContain("data_dir_lock_acquired");
    expect(log!.content).toContain('last completed "data_dir_lock_acquired"');
    expect(log!.level).toBe("abnormal");
  });

  test("log issue 2 core: external termination (shutdown/force-quit) -> archived with level external (no false alert)", () => {
    // Previous run: all milestones completed, no runtime exceptions, then hard-killed on shutdown
    startSession(["process_started", "data_dir_lock_acquired", "port_bound", "bootstrap_complete"]);

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    const log = readPreviousCrashLogIn(dir);
    expect(log).not.toBeNull();
    expect(log!.content).toContain("terminated externally");
    expect(log!.level).toBe("external"); // server.ts stays silent on external: tray users shutting down are not alerted
  });

  test("runtime exception recorded (uncaughtException) -> abnormal even when all milestones completed", () => {
    startSession(["process_started", "data_dir_lock_acquired", "port_bound", "bootstrap_complete"]);
    appendBootTraceIn(dir, "uncaughtException: TypeError: x is not a function", DEAD_PID);

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    const log = readPreviousCrashLogIn(dir);
    expect(log!.level).toBe("abnormal");
    expect(log!.content).toContain("uncaughtException");
  });

  test("pid liveness (multi-instance): never archives live instance pending, only dead ones", () => {
    // Neighbor instance (this test process, alive) + one dead process
    beginBootTraceIn(dir, process.pid);
    appendBootTraceIn(dir, "process_started", process.pid);
    startSessionCorpse();

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    expect(existsSync(PENDING(process.pid))).toBe(true); // Live instance pending untouched
    expect(existsSync(PENDING(DEAD_PID))).toBe(false); // Dead pending archived
    const log = readPreviousCrashLogIn(dir)!;
    expect(log.content).toContain("port_bound");

    function startSessionCorpse(): void {
      beginBootTraceIn(dir, DEAD_PID);
      for (const m of ["process_started", "data_dir_lock_acquired", "port_bound"]) appendBootTraceIn(dir, m, DEAD_PID);
    }
  });

  test("merges multiple dead pending files: takes highest severity (any abnormal -> abnormal)", () => {
    // Corpse 1: external termination; Corpse 2: startup crash (abnormal)
    beginBootTraceIn(dir, DEAD_PID);
    for (const m of ["process_started", "data_dir_lock_acquired", "port_bound", "bootstrap_complete"]) appendBootTraceIn(dir, m, DEAD_PID);
    beginBootTraceIn(dir, DEAD_PID_2);
    appendBootTraceIn(dir, "process_started", DEAD_PID_2);
    // Ensure deterministic mtime order (only affects concatenation order, not level)
    utimesSync(PENDING(DEAD_PID), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    const log = readPreviousCrashLogIn(dir)!;
    expect(log.level).toBe("abnormal");
    expect(log.content).toContain("---"); // Separator between merged entries
    expect(existsSync(PENDING(DEAD_PID))).toBe(false);
    expect(existsSync(PENDING(DEAD_PID_2))).toBe(false);
  });

  test("upgrade compat: legacy fixed-name pending (no pid) is collected as dead", () => {
    writeFileSync(
      LEGACY_PENDING(),
      "# Rikkahub runtime trace\npid: 12345\n\nMilestones:\n  [2026-01-01T00:00:00.000Z] 进程拉起\n",
      "utf8",
    );
    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    expect(existsSync(LEGACY_PENDING())).toBe(false);
    expect(readPreviousCrashLogIn(dir)!.level).toBe("abnormal"); // Only reached first milestone
  });

  test("key corner: direct shutdown -> temporary server.log; next clean start+exit -> log cleared", () => {
    startSession(["process_started", "data_dir_lock_acquired", "port_bound", "bootstrap_complete"]);
    // (shutdown = process vanishes without cleanExitIn)

    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    expect(readPreviousCrashLogIn(dir)).not.toBeNull();

    // This run starts and exits cleanly
    beginBootTraceIn(dir, DEAD_PID_2);
    appendBootTraceIn(dir, "process_started", DEAD_PID_2);
    cleanExitIn(dir, DEAD_PID_2); // Clean exit also clears server.log
    expect(existsSync(PENDING(DEAD_PID_2))).toBe(false);
    expect(existsSync(LOG())).toBe(false); // Archive cleared

    expect(capturePreviousBootTraceIn(dir)).toBe(false);
    expect(readPreviousCrashLogIn(dir)).toBeNull();
  });

  test("legacy server.log without level line defaults conservatively to abnormal", () => {
    writeFileSync(LOG(), "Legacy archived crash log without level marker\n", "utf8");
    expect(readPreviousCrashLogIn(dir)!.level).toBe("abnormal");
  });

  test("very early crash: pending with no milestones -> classified as before first milestone, abnormal", () => {
    beginBootTraceIn(dir, DEAD_PID); // Header only
    expect(capturePreviousBootTraceIn(dir)).toBe(true);
    const log = readPreviousCrashLogIn(dir)!;
    expect(log.content).toContain("before first milestone");
    expect(log.level).toBe("abnormal");
  });

  test("idempotency & edge cases: repeated cleanExit and capture without begin do not throw", () => {
    cleanExitIn(dir, DEAD_PID);
    cleanExitIn(dir, DEAD_PID);
    expect(capturePreviousBootTraceIn(dir)).toBe(false);
    expect(readPreviousCrashLogIn(dir)).toBeNull();
  });

  test("privacy boundary: log only contains milestones/process metadata, no conversation content or secrets", () => {
    startSession(["process_started", "port_bound"]);
    capturePreviousBootTraceIn(dir);
    const log = readPreviousCrashLogIn(dir)!;
    expect(log.content).not.toMatch(/apiKey|api_key|messages|conversation|prompt/i);
  });
});
