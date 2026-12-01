// persistence/data-dir-hygiene.ts — Data directory hygiene (Audit R1-13)
// Policy: only clean redundant/regenerable/expired artifacts, never sole copies; log info entries.
// - corrupt-* quarantine files: keep newest per family, delete others older than 30 days;
// - pi-agent/sessions/: retired jsonl-era directory, remove entirely (keep pi-agent/ itself);
// - updates/: delete installers/extracted-* with version <= APP_VERSION;
// - state.json.pre-memory-split.bak: delete when migrated and >30 days old (keep pre-sqlite.bak);
// - files/ orphan attachments: report stats only, do not auto-delete.

import { existsSync, readdirSync, rmSync, statSync, unlinkSync, type Dirent } from "node:fs";
import { basename, join } from "node:path";
import { dataDir, filesDir, memoryDir, piAgentDir, updatesCacheDir } from "../foundation/paths";
import { compareSemver } from "../foundation/utils";
import { APP_VERSION } from "../updates/index";
import { reportError } from "../observability/app-errors";
import { MEMORY_FILE_SPLIT_MIGRATION, state } from "./json-store";
import { collectReferencedFileIds } from "../backup/export";

const DAY_MS = 24 * 60 * 60 * 1000;
const CORRUPT_MAX_AGE_MS = 30 * DAY_MS;
const FOSSIL_MAX_AGE_MS = 30 * DAY_MS;
/** Orphan attachment scan walks all DB nodes; run periodically rather than every startup. */
const ORPHAN_STATS_LAUNCH_INTERVAL = 10;

/** Quarantine corrupt-* files: keep newest per base-name family; delete older ones past maxAgeMs. */
export function sweepCorruptQuarantineIn(dir: string, maxAgeMs = CORRUPT_MAX_AGE_MS, now = Date.now()): string[] {
  const removed: string[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return removed; }
  const families = new Map<string, { name: string; mtimeMs: number }[]>();
  for (const name of names) {
    const match = name.match(/^(.+)\.corrupt-\d+$/);
    if (!match) continue;
    try {
      const mtimeMs = statSync(join(dir, name)).mtimeMs;
      const list = families.get(match[1]!) ?? [];
      list.push({ name, mtimeMs });
      families.set(match[1]!, list);
    } catch { /* stat failed -> treat as missing */ }
  }
  const nameTs = (name: string) => Number(name.match(/\.corrupt-(\d+)$/)?.[1] ?? 0);
  for (const list of families.values()) {
    // Sort newest mtime first; break ties by filename timestamp.
    list.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (nameTs(b.name) - nameTs(a.name)));
    for (const item of list.slice(1)) {
      if (now - item.mtimeMs < maxAgeMs) continue;
      try {
        unlinkSync(join(dir, item.name));
        removed.push(item.name);
      } catch { /* ignore individual failure */ }
    }
  }
  return removed;
}

/** updates/: delete installers/extracted dirs whose parsed semver <= current version; keep unparseable names. */
export function sweepStaleInstallersIn(updatesDir: string, currentVersion: string): string[] {
  const removed: string[] = [];
  let entries: Dirent[];
  try { entries = readdirSync(updatesDir, { withFileTypes: true }); } catch { return removed; }
  for (const entry of entries) {
    const version = entry.name.match(/\d+\.\d+\.\d+/)?.[0];
    if (!version || compareSemver(version, currentVersion) > 0) continue;
    const fullPath = join(updatesDir, entry.name);
    try {
      if (entry.isDirectory()) rmSync(fullPath, { recursive: true, force: true });
      else unlinkSync(fullPath);
      removed.push(entry.name);
    } catch { /* busy/locked, retry next startup */ }
  }
  return removed;
}

/** Legacy 1.3.2 memory-split snapshot: delete once migrated and past maxAgeMs (unused by recovery chain). */
export function sweepMemorySplitFossilIn(dir: string, migrationDone: boolean, maxAgeMs = FOSSIL_MAX_AGE_MS, now = Date.now()): boolean {
  if (!migrationDone) return false;
  const bakPath = join(dir, "state.json.pre-memory-split.bak");
  try {
    if (!existsSync(bakPath)) return false;
    if (now - statSync(bakPath).mtimeMs < maxAgeMs) return false;
    unlinkSync(bakPath);
    return true;
  } catch {
    return false;
  }
}

export interface OrphanUploadStats {
  /** Ledger entries not referenced by any conversation or gallery item. */
  orphanEntries: number;
  orphanBytes: number;
  /** Physical files in files/ with no matching ledger entry. */
  untrackedFiles: number;
  untrackedBytes: number;
}

export function computeOrphanUploadStats(referenced: Set<number>): OrphanUploadStats {
  let orphanEntries = 0;
  let orphanBytes = 0;
  const ledgerBasenames = new Set<string>();
  const ledgerIds = new Set<number>();
  for (const f of state.files) {
    ledgerIds.add(f.id);
    const path = f.path && existsSync(f.path) ? f.path : "";
    if (path) ledgerBasenames.add(basename(path));
    if (referenced.has(f.id)) continue;
    orphanEntries++;
    if (path) {
      try { orphanBytes += statSync(path).size; } catch { /* ignore */ }
    }
  }
  let untrackedFiles = 0;
  let untrackedBytes = 0;
  try {
    for (const name of readdirSync(filesDir)) {
      if (ledgerBasenames.has(name)) continue;
      // Extracted text sidecar <id>.extracted.txt counts as tracked if id is in ledger
      const sidecarId = name.match(/^(\d+)\.extracted\.txt$/)?.[1];
      if (sidecarId && ledgerIds.has(Number(sidecarId))) continue;
      try {
        const st = statSync(join(filesDir, name));
        if (!st.isFile()) continue;
        untrackedFiles++;
        untrackedBytes += st.size;
      } catch { /* ignore */ }
    }
  } catch { /* files/ missing */ }
  return { orphanEntries, orphanBytes, untrackedFiles, untrackedBytes };
}

/** P7 one-time cleanup: remove retired jsonl-era pi-agent/sessions/ directory. */
function sweepPiSessionsDirOnce(): boolean {
  const retiredDir = join(piAgentDir, "sessions");
  try {
    if (!existsSync(retiredDir)) return false;
    rmSync(retiredDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/** Async entry point for post-startup data directory hygiene (called by server.ts). */
export async function runDataDirHygiene(): Promise<void> {
  try {
    // Defer past initial startup request burst
    await Bun.sleep(3_000);
    if (sweepPiSessionsDirOnce()) {
      reportError("persistence", "info", "Data directory hygiene: removed retired engine session directory", "pi-agent/sessions/ (legacy jsonl)", "hygiene_pi_sessions_retired");
    }
    const removedCorrupt = [...sweepCorruptQuarantineIn(dataDir), ...sweepCorruptQuarantineIn(memoryDir)];
    if (removedCorrupt.length > 0) {
      reportError("persistence", "info", `Data directory hygiene: removed ${removedCorrupt.length} expired corrupt quarantine file(s)`, removedCorrupt.join(", "), "hygiene_corrupt_cleaned", { count: removedCorrupt.length });
    }
    const removedInstallers = sweepStaleInstallersIn(updatesCacheDir, APP_VERSION);
    if (removedInstallers.length > 0) {
      reportError("persistence", "info", `Data directory hygiene: removed ${removedInstallers.length} outdated installer artifact(s)`, removedInstallers.join(", "), "hygiene_installers_cleaned", { count: removedInstallers.length });
    }
    const memorySplitDone = Array.isArray(state.appliedMigrations) && state.appliedMigrations.includes(MEMORY_FILE_SPLIT_MIGRATION);
    if (sweepMemorySplitFossilIn(dataDir, memorySplitDone)) {
      reportError("persistence", "info", "Data directory hygiene: removed legacy migration snapshot", "state.json.pre-memory-split.bak", "hygiene_legacy_snapshot_cleaned");
    }
    // Report orphan attachment stats periodically without deleting
    if (state.launchCount % ORPHAN_STATS_LAUNCH_INTERVAL === 1) {
      await Bun.sleep(0);
      const stats = computeOrphanUploadStats(collectReferencedFileIds());
      if (stats.orphanEntries > 0 || stats.untrackedFiles > 0) {
        const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
        reportError(
          "persistence",
          "info",
          `Attachment directory stats: ${stats.orphanEntries} unreferenced entries (~${mb(stats.orphanBytes)} MB); ${stats.untrackedFiles} untracked files (~${mb(stats.untrackedBytes)} MB). Not auto-deleted; back up before cleaning`,
          undefined,
          "orphan_stats",
          {
            orphans: stats.orphanEntries,
            orphanMb: mb(stats.orphanBytes),
            untracked: stats.untrackedFiles,
            untrackedMb: mb(stats.untrackedBytes),
          },
        );
      }
    }
  } catch (err) {
    reportError("persistence", "warn", "Data directory hygiene failed; unaffected, will retry next startup", err, "hygiene_failed");
  }
}
