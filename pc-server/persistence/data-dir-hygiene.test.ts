// Full audit R1-13 regression test: three categories of data-dir hygiene sweeps.
// Safety rules: keep newest corrupt quarantine per family (forensic copy); updates/ only deletes
// parseable versions <= current; pre-memory-split.bak retires only when migration marker exists AND aged out.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sweepCorruptQuarantineIn, sweepMemorySplitFossilIn, sweepStaleInstallersIn } from "./data-dir-hygiene";

const DAY_MS = 24 * 60 * 60 * 1000;

function freshDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("sweepCorruptQuarantineIn (keep newest per family, sweep aged)", () => {
  test("keeps newest regardless of age; deletes older aged files; leaves non-corrupt untouched", () => {
    const dir = freshDir("rikka-corrupt-");
    writeFileSync(join(dir, "rikka_hub.db.corrupt-100"), "old");
    writeFileSync(join(dir, "rikka_hub.db.corrupt-200"), "newer");
    writeFileSync(join(dir, "rikka_hub.db"), "live");
    // Use future clock to simulate both files aged out
    const removed = sweepCorruptQuarantineIn(dir, 30 * DAY_MS, Date.now() + 60 * DAY_MS);
    expect(removed).toEqual(["rikka_hub.db.corrupt-100"]);
    expect(existsSync(join(dir, "rikka_hub.db.corrupt-200"))).toBe(true);
    expect(existsSync(join(dir, "rikka_hub.db"))).toBe(true);
  });

  test("keeps older copies within 30-day forensic window", () => {
    const dir = freshDir("rikka-corrupt-");
    writeFileSync(join(dir, "global_memory.json.corrupt-1"), "a");
    writeFileSync(join(dir, "global_memory.json.corrupt-2"), "b");
    expect(sweepCorruptQuarantineIn(dir)).toEqual([]);
  });
});

describe("sweepStaleInstallersIn (delete <= current version, keep unparseable)", () => {
  test("deletes older/same version installers and dirs, keeps newer and unparseable", () => {
    const dir = freshDir("rikka-updates-");
    writeFileSync(join(dir, "Rikkahub_1.4.1_x64-setup.exe"), "old");
    writeFileSync(join(dir, "Rikkahub_1.5.0_x64-setup.exe"), "current");
    writeFileSync(join(dir, "Rikkahub_1.6.0_x64-setup.exe"), "newer");
    writeFileSync(join(dir, "notes.txt"), "no-version");
    mkdirSync(join(dir, "extracted-Rikkahub_1.4.1_x64"));
    writeFileSync(join(dir, "extracted-Rikkahub_1.4.1_x64", "inner.bin"), "x");

    const removed = sweepStaleInstallersIn(dir, "1.5.0").sort();
    expect(removed).toEqual(["Rikkahub_1.4.1_x64-setup.exe", "Rikkahub_1.5.0_x64-setup.exe", "extracted-Rikkahub_1.4.1_x64"]);
    expect(existsSync(join(dir, "Rikkahub_1.6.0_x64-setup.exe"))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
  });

  test("missing updates/ dir -> empty result without throwing", () => {
    expect(sweepStaleInstallersIn(join(tmpdir(), "rikka-nonexistent-dir"), "1.5.0")).toEqual([]);
  });
});

describe("sweepMemorySplitFossilIn (1.3.2 legacy backup: marker + age)", () => {
  test("untouched if migration incomplete or not aged; deleted when both hold", () => {
    const dir = freshDir("rikka-fossil-");
    const bak = join(dir, "state.json.pre-memory-split.bak");
    writeFileSync(bak, "fossil");

    expect(sweepMemorySplitFossilIn(dir, false, 30 * DAY_MS, Date.now() + 60 * DAY_MS)).toBe(false);
    expect(existsSync(bak)).toBe(true);
    expect(sweepMemorySplitFossilIn(dir, true, 30 * DAY_MS, Date.now())).toBe(false);
    expect(existsSync(bak)).toBe(true);
    expect(sweepMemorySplitFossilIn(dir, true, 30 * DAY_MS, Date.now() + 60 * DAY_MS)).toBe(true);
    expect(existsSync(bak)).toBe(false);
  });

  test("never sweeps pre-sqlite.bak (recovery fallback)", () => {
    const dir = freshDir("rikka-fossil-");
    writeFileSync(join(dir, "state.json.pre-sqlite.bak"), "load-bearing");
    sweepMemorySplitFossilIn(dir, true, 30 * DAY_MS, Date.now() + 365 * DAY_MS);
    sweepCorruptQuarantineIn(dir, 30 * DAY_MS, Date.now() + 365 * DAY_MS);
    expect(existsSync(join(dir, "state.json.pre-sqlite.bak"))).toBe(true);
  });
});
