// persistence/instance-lock.ts — Single-instance PID lockfile for dataDir (Audit 1-5).
// Prevents two server processes from concurrently overwriting state.json in the same dataDir.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "../foundation/paths";

const LOCK_FILENAME = "pc-server.lock";

export class DataDirLockedError extends Error {
  constructor(
    readonly holderPid: number,
    readonly lockPath: string,
  ) {
    super(
      `Data directory is in use by another RikkaHub instance (PID ${holderPid}). ` +
        `If no instance is running, delete ${lockPath} and retry.`,
    );
    this.name = "DataDirLockedError";
  }
}

/** Liveness probe via kill(pid, 0); EPERM also means the process is alive. */
function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireDataDirLockIn(dir: string, isPidAlive: (pid: number) => boolean = defaultIsPidAlive): string {
  mkdirSync(dir, { recursive: true });
  const lockPath = join(dir, LOCK_FILENAME);
  if (existsSync(lockPath)) {
    let holderPid = 0;
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
      holderPid = Number(parsed.pid) || 0;
    } catch { /* corrupt -> stale lock, take over */ }
    if (holderPid > 0 && holderPid !== process.pid && isPidAlive(holderPid)) {
      throw new DataDirLockedError(holderPid, lockPath);
    }
  }
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  return lockPath;
}

/** Release lock only if owned by current PID. */
export function releaseDataDirLockIn(dir: string): void {
  const lockPath = join(dir, LOCK_FILENAME);
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
    if (Number(parsed.pid) === process.pid) rmSync(lockPath);
  } catch { /* missing/corrupt -> nothing to release */ }
}

export function acquireDataDirLock(): string {
  return acquireDataDirLockIn(dataDir);
}

export function releaseDataDirLock(): void {
  releaseDataDirLockIn(dataDir);
}
