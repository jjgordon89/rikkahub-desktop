// 1-5 regression: dataDir single-instance mutex lock.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DataDirLockedError, acquireDataDirLockIn, releaseDataDirLockIn } from "./instance-lock";

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "rikka-lock-"));
}

describe("dataDir mutex lock (1-5)", () => {
  test("acquires lock when unlocked and writes own PID", () => {
    const dir = makeDir();
    try {
      const lockPath = acquireDataDirLockIn(dir);
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
      expect(parsed.pid).toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects startup when holder is alive, with PID and lock path in error", () => {
    const dir = makeDir();
    try {
      writeFileSync(join(dir, "pc-server.lock"), JSON.stringify({ pid: 99999, startedAt: 1 }));
      expect(() => acquireDataDirLockIn(dir, () => true)).toThrow(DataDirLockedError);
      try {
        acquireDataDirLockIn(dir, () => true);
      } catch (err) {
        expect((err as DataDirLockedError).holderPid).toBe(99999);
        expect((err as DataDirLockedError).message).toContain("99999");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("takes over stale lock when holder is dead", () => {
    const dir = makeDir();
    try {
      writeFileSync(join(dir, "pc-server.lock"), JSON.stringify({ pid: 99999, startedAt: 1 }));
      const lockPath = acquireDataDirLockIn(dir, () => false);
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
      expect(parsed.pid).toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("treats corrupted lock file as stale and takes over", () => {
    const dir = makeDir();
    try {
      writeFileSync(join(dir, "pc-server.lock"), "not-json{{{");
      const lockPath = acquireDataDirLockIn(dir, () => true);
      expect(JSON.parse(readFileSync(lockPath, "utf8")).pid).toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("release only removes own lock and leaves others untouched", () => {
    const dir = makeDir();
    try {
      acquireDataDirLockIn(dir);
      releaseDataDirLockIn(dir);
      expect(existsSync(join(dir, "pc-server.lock"))).toBe(false);

      writeFileSync(join(dir, "pc-server.lock"), JSON.stringify({ pid: 99999 }));
      releaseDataDirLockIn(dir);
      expect(existsSync(join(dir, "pc-server.lock"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("re-acquiring in the same process does not self-deadlock", () => {
    const dir = makeDir();
    try {
      acquireDataDirLockIn(dir);
      expect(() => acquireDataDirLockIn(dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
