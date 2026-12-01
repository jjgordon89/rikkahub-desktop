// 1-4 regression: startup sweep of leftover state.json.*.tmp files (each is a full state copy containing all API keys).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sweepStaleStateTempFilesIn } from "./json-store";

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "rikka-tmp-sweep-"));
}

function writeAged(path: string, ageMs: number): void {
  writeFileSync(path, "{}");
  const t = new Date(Date.now() - ageMs);
  utimesSync(path, t, t);
}

describe("sweepStaleStateTempFilesIn(1-4)", () => {
  test("sweeps all three stale .tmp naming patterns while preserving state.json and backups", () => {
    const dir = makeDir();
    try {
      const hourOld = 60 * 60 * 1000;
      writeAged(join(dir, "state.json.1234.1700000000000.0.tmp"), hourOld);
      writeAged(join(dir, "state.json.migrate.1234.1700000000000.tmp"), hourOld);
      writeAged(join(dir, "state.json.mem-migrate.1234.1700000000000.tmp"), hourOld);
      writeAged(join(dir, "state.json.pre-sqlite.bak.1234.tmp"), hourOld);
      writeFileSync(join(dir, "state.json"), "{}");
      writeFileSync(join(dir, "state.json.daily.bak"), "{}");
      writeFileSync(join(dir, "other.tmp"), "{}");

      const removed = sweepStaleStateTempFilesIn(dir, "state.json");

      expect(removed).toBe(4);
      expect(existsSync(join(dir, "state.json"))).toBe(true);
      expect(existsSync(join(dir, "state.json.daily.bak"))).toBe(true);
      expect(existsSync(join(dir, "other.tmp"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("age guard: keeps recent .tmp files under 10 minutes old (may be written by a concurrent instance)", () => {
    const dir = makeDir();
    try {
      writeAged(join(dir, "state.json.9999.1700000000000.0.tmp"), 1000);
      const removed = sweepStaleStateTempFilesIn(dir, "state.json");
      expect(removed).toBe(0);
      expect(existsSync(join(dir, "state.json.9999.1700000000000.0.tmp"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("silently returns 0 when directory does not exist", () => {
    expect(sweepStaleStateTempFilesIn(join(tmpdir(), "rikka-not-exist-xyz"), "state.json")).toBe(0);
  });
});
