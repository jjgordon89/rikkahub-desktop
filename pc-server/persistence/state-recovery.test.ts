// Audit 1-2/1-3 regression tests: state.json corruption recovery chain, rolling daily backup,
// unified mtime freshness sorting, fresher recovery adoption on startup, and obsolete/aged sweep.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  maybeAdoptFresherRecovery,
  maybeWriteDailyBackupTo,
  recoverStateFromBackups,
  sweepAgedRecoveryArchivesIn,
  sweepObsoleteRecoveryFilesIn,
} from "./json-store";

function tempDataDir(): { dir: string; statePath: string } {
  const dir = mkdtempSync(join(tmpdir(), "rkh-state-recovery-"));
  return { dir, statePath: join(dir, "state.json") };
}

/** Write file with explicit mtime (second precision for deterministic test clock). */
function writeWithMtime(path: string, content: string, mtimeSec: number): void {
  writeFileSync(path, content);
  utimesSync(path, mtimeSec, mtimeSec);
}

const NOW_SEC = Math.floor(Date.now() / 1000);

describe("recoverStateFromBackups (1-2 recovery chain, unified mtime freshness)", () => {
  test("prefers newest recovery file and keeps it in place until next successful save", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(join(dir, "state.json.recovery-1000.json"), JSON.stringify({ settings: { assistantId: "old" } }), NOW_SEC - 100);
    writeWithMtime(join(dir, "state.json.recovery-2000.json"), JSON.stringify({ settings: { assistantId: "new" } }), NOW_SEC - 50);
    writeWithMtime(join(dir, "state.json.pre-sqlite.bak"), JSON.stringify({ settings: { assistantId: "legacy" } }), NOW_SEC - 9000);

    const recovered = recoverStateFromBackups(dir, statePath);
    expect((recovered?.state.settings as { assistantId: string }).assistantId).toBe("new");
    expect(recovered?.source).toBe("state.json.recovery-2000.json");
    // Do not rename/archive: if we crash before the first save, startup must re-adopt the same file
    const names = readdirSync(dir);
    expect(names).toContain("state.json.recovery-2000.json");
    expect(names).toContain("state.json.recovery-1000.json");
  });

  test("falls back to older recovery when newest recovery is corrupt", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(join(dir, "state.json.recovery-1000.json"), JSON.stringify({ settings: { assistantId: "older-valid" } }), NOW_SEC - 100);
    writeWithMtime(join(dir, "state.json.recovery-2000.json"), "{corrupt-json", NOW_SEC - 50);

    const recovered = recoverStateFromBackups(dir, statePath);
    expect((recovered?.state.settings as { assistantId: string }).assistantId).toBe("older-valid");
  });

  test("R1-2: stale recovery from months ago must not beat yesterday's daily.bak", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(join(dir, "state.json.recovery-1000.json"), JSON.stringify({ settings: { assistantId: "3-months-old-recovery" } }), NOW_SEC - 90 * 24 * 3600);
    writeWithMtime(`${statePath}.daily.bak`, JSON.stringify({ settings: { assistantId: "yesterday" } }), NOW_SEC - 24 * 3600);

    const recovered = recoverStateFromBackups(dir, statePath);
    expect((recovered?.state.settings as { assistantId: string }).assistantId).toBe("yesterday");
    // daily.bak is not a recovery file and must not be renamed
    expect(readdirSync(dir)).toContain("state.json.daily.bak");
  });

  test("uses rolling daily backup when no recovery file exists", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(`${statePath}.daily.bak`, JSON.stringify({ settings: { assistantId: "yesterday" } }), NOW_SEC - 24 * 3600);
    writeWithMtime(join(dir, "state.json.pre-sqlite.bak"), JSON.stringify({ settings: { assistantId: "legacy" } }), NOW_SEC - 9000 * 3600);

    const recovered = recoverStateFromBackups(dir, statePath);
    expect((recovered?.state.settings as { assistantId: string }).assistantId).toBe("yesterday");
  });

  test("uses pre-sqlite.bak when it is the only backup left", () => {
    const { dir, statePath } = tempDataDir();
    writeFileSync(join(dir, "state.json.pre-sqlite.bak"), JSON.stringify({ settings: { assistantId: "legacy" } }));

    const recovered = recoverStateFromBackups(dir, statePath);
    expect((recovered?.state.settings as { assistantId: string }).assistantId).toBe("legacy");
    expect(recovered?.source).toContain("pre-sqlite.bak");
  });

  test("returns null for empty directory", () => {
    const { dir, statePath } = tempDataDir();
    expect(recoverStateFromBackups(dir, statePath)).toBeNull();
  });
});

describe("maybeAdoptFresherRecovery (state.json valid but older than recovery)", () => {
  test("adopts recovery newer than state.json and keeps file in place (idempotent)", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(statePath, JSON.stringify({ settings: { assistantId: "last-saved" } }), NOW_SEC - 3600);
    writeWithMtime(join(dir, "state.json.recovery-9000.json"), JSON.stringify({ settings: { assistantId: "last-before-exit" } }), NOW_SEC - 60);

    const adopted = maybeAdoptFresherRecovery(dir, statePath);
    expect((adopted?.state.settings as { assistantId: string }).assistantId).toBe("last-before-exit");
    expect(readdirSync(dir)).toContain("state.json.recovery-9000.json");
    // Idempotent: running again adopts the same file
    const again = maybeAdoptFresherRecovery(dir, statePath);
    expect((again?.state.settings as { assistantId: string }).assistantId).toBe("last-before-exit");
  });

  test("ignores recovery older than state.json", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(statePath, JSON.stringify({ settings: { assistantId: "latest" } }), NOW_SEC - 60);
    writeWithMtime(join(dir, "state.json.recovery-1000.json"), JSON.stringify({ settings: { assistantId: "stale" } }), NOW_SEC - 3600);

    expect(maybeAdoptFresherRecovery(dir, statePath)).toBeNull();
    expect(readdirSync(dir)).toContain("state.json.recovery-1000.json"); // Left intact for save path to sweep
  });

  test("falls back to next fresher recovery when newest is corrupt", () => {
    const { dir, statePath } = tempDataDir();
    writeWithMtime(statePath, JSON.stringify({ settings: { assistantId: "old" } }), NOW_SEC - 3600);
    writeWithMtime(join(dir, "state.json.recovery-8000.json"), JSON.stringify({ settings: { assistantId: "second-newest-valid" } }), NOW_SEC - 120);
    writeWithMtime(join(dir, "state.json.recovery-9000.json"), "{corrupt", NOW_SEC - 60);

    const adopted = maybeAdoptFresherRecovery(dir, statePath);
    expect((adopted?.state.settings as { assistantId: string }).assistantId).toBe("second-newest-valid");
  });

  test("returns null when state.json does not exist", () => {
    const { dir, statePath } = tempDataDir();
    writeFileSync(join(dir, "state.json.recovery-9000.json"), JSON.stringify({ settings: {} }));
    expect(maybeAdoptFresherRecovery(dir, statePath)).toBeNull();
  });
});

describe("recovery sweep (R1-2 #1/#3)", () => {
  test("sweepObsoleteRecoveryFilesIn deletes only recovery-*.json, keeping .applied and daily.bak", () => {
    const { dir, statePath } = tempDataDir();
    writeFileSync(join(dir, "state.json.recovery-1000.json"), "{}");
    writeFileSync(join(dir, "state.json.recovery-2000.json"), "{}");
    writeFileSync(join(dir, "state.json.recovery-500.json.applied-600"), "{}");
    writeFileSync(`${statePath}.daily.bak`, "{}");

    expect(sweepObsoleteRecoveryFilesIn(dir)).toBe(2);
    const names = readdirSync(dir);
    expect(names).not.toContain("state.json.recovery-1000.json");
    expect(names).not.toContain("state.json.recovery-2000.json");
    expect(names).toContain("state.json.recovery-500.json.applied-600");
    expect(names).toContain("state.json.daily.bak");
  });

  test("sweepAgedRecoveryArchivesIn deletes expired .applied, keeping recent archives and active recovery", () => {
    const { dir } = tempDataDir();
    writeWithMtime(join(dir, "state.json.recovery-1.json.applied-2"), "{}", NOW_SEC - 40 * 24 * 3600);
    writeWithMtime(join(dir, "state.json.recovery-3.json.applied-4"), "{}", NOW_SEC - 3 * 24 * 3600);
    writeWithMtime(join(dir, "state.json.recovery-5000.json"), "{}", NOW_SEC - 40 * 24 * 3600);

    expect(sweepAgedRecoveryArchivesIn(dir)).toBe(1);
    const names = readdirSync(dir);
    expect(names).not.toContain("state.json.recovery-1.json.applied-2");
    expect(names).toContain("state.json.recovery-3.json.applied-4");
    expect(names).toContain("state.json.recovery-5000.json"); // Unadopted recovery is not deleted by age
  });
});

describe("maybeWriteDailyBackupTo (1-3 rolling daily backup)", () => {
  test("writes once per day and overwrites on the next day", () => {
    const { statePath } = tempDataDir();
    const bakPath = `${statePath}.daily.bak`;
    const day1 = new Date("2099-01-01T08:00:00Z");
    const day1Later = new Date("2099-01-01T20:00:00Z");
    const day2 = new Date("2099-01-02T08:00:00Z");

    expect(maybeWriteDailyBackupTo(bakPath, '{"v":1}', day1)).toBe(true);
    expect(statSync(bakPath).size).toBeGreaterThan(0);
    const firstMtime = statSync(bakPath).mtimeMs;

    // Second call same day: skipped via in-memory guard
    expect(maybeWriteDailyBackupTo(bakPath, '{"v":2}', day1Later)).toBe(false);
    expect(statSync(bakPath).mtimeMs).toBe(firstMtime);

    // Next day: overwrites the same single-generation file
    expect(maybeWriteDailyBackupTo(bakPath, '{"v":3}', day2)).toBe(true);
    expect(JSON.parse(require("node:fs").readFileSync(bakPath, "utf8")).v).toBe(3);
  });
});
