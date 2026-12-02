// persistence/json-store.ts — state.json I/O and state container
// Discipline: handles state persistence and sharing without business logic.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import * as fsPromises from "node:fs/promises";
import { dataDir, statePath } from "../foundation/paths";
import { reportError } from "../observability/app-errors";
import type { State } from "../foundation/types";

// Migration constant: immutable origin version tag, moved from server.ts for self-contained persistence.
export const CONVERSATIONS_SQLITE_MIGRATION = "conversations-sqlite-1.2.6";
export const MEMORY_FILE_SPLIT_MIGRATION = "memory-file-split-1.3.2";

// Global state object, initialized at startup by bootstrap() via setState(loadState()).
export let state!: State;
export function setState(next: State) { state = next; }

/** R1-1: Bun.serve binds the port before loadState runs, so this performs a lightweight
 *  peek of preferredPort from state.json. Returns null on any error (missing/corrupt/invalid)
 *  to fall back to the default port; loadState handles recovery afterward. */
export function peekPreferredPortIn(statePathValue: string): number | null {
  try {
    if (!existsSync(statePathValue)) return null;
    const parsed = JSON.parse(readFileSync(statePathValue, "utf8")) as { settings?: { preferredPort?: unknown } };
    const port = parsed.settings?.preferredPort;
    return typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

export function peekPreferredPort(): number | null {
  return peekPreferredPortIn(statePath);
}

let pendingThrottledSave: ReturnType<typeof setTimeout> | null = null;
let pendingStatsSave: ReturnType<typeof setTimeout> | null = null;
let lastSaveStateMs = 0;
const STREAM_SAVE_INTERVAL_MS = 200;
const STATS_SAVE_DELAY_MS = 30_000;

/** Persist usage counters without rewriting state.json on every request log. */
export function scheduleStatsSave() {
  if (pendingStatsSave) clearTimeout(pendingStatsSave);
  pendingStatsSave = setTimeout(() => {
    pendingStatsSave = null;
    saveState();
  }, STATS_SAVE_DELAY_MS);
}

export function scheduleThrottledSaveState() {
  const now = Date.now();
  const elapsed = now - lastSaveStateMs;
  if (elapsed >= STREAM_SAVE_INTERVAL_MS) {
    if (pendingThrottledSave) {
      clearTimeout(pendingThrottledSave);
      pendingThrottledSave = null;
    }
    saveState();
    return;
  }
  if (pendingThrottledSave) return;
  pendingThrottledSave = setTimeout(() => {
    pendingThrottledSave = null;
    saveState();
  }, STREAM_SAVE_INTERVAL_MS - elapsed);
}

let activeSaveStatePromise: Promise<void> | null = null;
let coalescedSaveRequested = false;

async function performStateSave(): Promise<void> {
  lastSaveStateMs = Date.now();
  mkdirSync(dataDir, { recursive: true });
  // No pretty-printing — state.json is read by the server, not humans. On a large state
  // (post-import), the indentation alone can double serialize CPU cost.
  // logs is an in-memory buffer (cleared on restart), omitted from state.json via undefined.
  // conversations is excluded only once the conversations-sqlite-1.2.6 migration marker is set;
  // otherwise kept so state.json remains a valid retry source if migration fails.
  const convSqliteMigrated = Array.isArray(state.appliedMigrations)
    && state.appliedMigrations.includes(CONVERSATIONS_SQLITE_MIGRATION);
  const memoryFileSplit = Array.isArray(state.appliedMigrations)
    && state.appliedMigrations.includes(MEMORY_FILE_SPLIT_MIGRATION);
  // Same as conversations: keep state.memories until memory migration completes so retries are safe;
  // once migrated, omit it so memory/ is authoritative.
  const content = JSON.stringify({
    ...state,
    logs: undefined,
    ...(convSqliteMigrated ? { conversations: undefined } : {}),
    ...(memoryFileSplit ? { memories: undefined, nextMemoryId: undefined } : {}),
  });
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tempPath = `${statePath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
    try {
      // Bun.write is non-blocking — yields to the event loop while the OS does the I/O.
      await Bun.write(tempPath, content);
      // fs.promises.rename is also non-blocking. The atomic temp-then-rename pattern
      // protects against torn writes if the process is killed mid-save.
      await fsPromises.rename(tempPath, statePath);
      maybeWriteDailyBackup(content);
      sweepObsoleteRecoveryFilesIfArmed();
      return;
    } catch (errorValue) {
      lastError = errorValue;
      try { await fsPromises.unlink(tempPath); } catch { /* cleanup best-effort */ }
      // Backoff via setTimeout/await rather than busy-wait — frees the event loop during
      // the retry delay. Windows occasionally holds locks on state.json briefly (e.g.
      // virus scanners), so the retries are still worth keeping.
      await new Promise<void>((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  // Audit 1-2: Instead of a non-atomic direct write fallback (which risks tearing state.json),
  // write a fresh recovery sidecar file; loadState prioritizes the newest recovery file.
  // P2-1: Report save failures visibly so config loss is never silent.
  try {
    await Bun.write(`${statePath}.recovery-${Date.now()}.json`, content);
    recoverySweepArmed = true; // Recovery file on disk; sweep after next successful save
    reportError("persistence", "error", "Failed to save settings; wrote recovery file for automatic restore on restart", lastError, "state_save_failed_rescued");
  } catch (recErr) {
    reportError("persistence", "error", "Failed to save settings and recovery file; changes were not saved", lastError ?? recErr, "state_save_failed");
  }
}

// ----- Audit 1-3: Rolling daily state.json backup (single generation) -----
// Writes state.json.daily.bak after the first successful save each day, forming a recovery
// tier with recovery-*.json (latest) -> daily.bak (at most 1 day old) -> pre-sqlite.bak.

let dailyBackupDoneForDay: string | null = null;

/** Parameterized helper for tests; returns whether a backup was written. Warns on failure without blocking saves. */
export function maybeWriteDailyBackupTo(bakPath: string, content: string, now = new Date()): boolean {
  const today = now.toISOString().slice(0, 10);
  if (dailyBackupDoneForDay === today) return false;
  try {
    try {
      // Avoid duplicate writes on the same day across restarts based on backup mtime
      if (new Date(statSync(bakPath).mtimeMs).toISOString().slice(0, 10) === today) {
        dailyBackupDoneForDay = today;
        return false;
      }
    } catch { /* missing -> write */ }
    const tempPath = `${bakPath}.${process.pid}.tmp`;
    writeFileSync(tempPath, content);
    renameSync(tempPath, bakPath);
    dailyBackupDoneForDay = today;
    return true;
  } catch (err) {
    dailyBackupDoneForDay = today; // Do not retry/warn repeatedly today
    reportError("persistence", "warn", "Failed to write daily settings backup; primary data is unaffected", err, "daily_backup_failed");
    return false;
  }
}

function maybeWriteDailyBackup(content: string): void {
  maybeWriteDailyBackupTo(`${statePath}.daily.bak`, content);
}

/** Recovery result: includes backup source and timestamp so callers can inform the user (R1-2 #4). */
export interface RecoveredStateInfo {
  state: Partial<State>;
  source: string;
  mtimeMs: number;
}

/** Audit 1-2: Fallback chain when state.json is corrupt (called after loadState parse failure).
 *  Candidates: recovery-*.json, daily.bak, pre-sqlite.bak. Sorted by mtime (newest first),
 *  breaking ties by recovery > daily > pre-sqlite so stale recovery files never beat fresher daily backups. */
export function recoverStateFromBackups(dataDirPath: string, statePathValue: string): RecoveredStateInfo | null {
  interface Candidate { path: string; source: string; mtimeMs: number; rank: number }
  const candidates: Candidate[] = [];
  try {
    for (const name of readdirSync(dataDirPath)) {
      if (!name.startsWith("state.json.recovery-") || !name.endsWith(".json")) continue;
      const candidatePath = join(dataDirPath, name);
      try {
        candidates.push({ path: candidatePath, source: name, mtimeMs: statSync(candidatePath).mtimeMs, rank: 0 });
      } catch { /* stat failed -> treat as missing */ }
    }
  } catch { /* readdir failed -> only fixed candidates */ }
  const fixed = [
    { path: `${statePathValue}.daily.bak`, source: "daily.bak (rolling daily backup, at most 1 day old)", rank: 1 },
    { path: join(dataDirPath, "state.json.pre-sqlite.bak"), source: "pre-sqlite.bak (migration snapshot, may be stale)", rank: 2 },
  ];
  for (const f of fixed) {
    try {
      candidates.push({ ...f, mtimeMs: statSync(f.path).mtimeMs });
    } catch { /* missing */ }
  }
  // Sort by mtime desc; break ties by rank, then filename timestamp desc for recovery files.
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.rank - b.rank) || b.source.localeCompare(a.source));
  // Keep adopted recovery files in place until the first successful save (idempotent across crashes);
  // sweepObsoleteRecoveryFilesIfArmed cleans them up once state.json is safely saved.
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(c.path, "utf8")) as Partial<State>;
      console.error(`[loadState] Recovered from backup: ${c.source} (saved at ${new Date(c.mtimeMs).toISOString()})`);
      return { state: parsed, source: c.source, mtimeMs: c.mtimeMs };
    } catch { /* candidate corrupt -> try next */ }
  }
  return null;
}

/** R1-2: Check recovery files even when state.json is valid, in case the process exited right
 *  after writing a recovery file. Adopts a recovery file only if strictly newer (mtime) than
 *  state.json; leaves it in place until the first successful save sweeps it. */
export function maybeAdoptFresherRecovery(dataDirPath: string, statePathValue: string): RecoveredStateInfo | null {
  let stateMtimeMs: number;
  try { stateMtimeMs = statSync(statePathValue).mtimeMs; } catch { return null; }
  let names: string[];
  try { names = readdirSync(dataDirPath); } catch { return null; }
  const fresher = names
    .filter((n) => n.startsWith("state.json.recovery-") && n.endsWith(".json"))
    .flatMap((n) => {
      const p = join(dataDirPath, n);
      try {
        const mtimeMs = statSync(p).mtimeMs;
        return mtimeMs > stateMtimeMs ? [{ path: p, source: n, mtimeMs }] : [];
      } catch { return []; }
    })
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.source.localeCompare(a.source));
  for (const c of fresher) {
    try {
      const parsed = JSON.parse(readFileSync(c.path, "utf8")) as Partial<State>;
      return { state: parsed, source: c.source, mtimeMs: c.mtimeMs };
    } catch { /* recovery corrupt -> try next fresher */ }
  }
  return null;
}

// ── R1-2 #1: Sweep obsolete recovery files after successful save ───────
// A newly saved state.json is strictly newer than any recovery file on disk, and stale
// recovery files contain full API keys. Sweeps once on first save, then only when re-armed.
let recoverySweepArmed = true;

export function sweepObsoleteRecoveryFilesIn(dir: string): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith("state.json.recovery-") || !name.endsWith(".json")) continue;
    try { unlinkSync(join(dir, name)); removed++; } catch { /* ignore individual failure */ }
  }
  if (removed > 0) console.log(`[state] Swept ${removed} obsolete recovery file(s)`);
  return removed;
}

function sweepObsoleteRecoveryFilesIfArmed(): void {
  if (!recoverySweepArmed) return;
  recoverySweepArmed = false;
  sweepObsoleteRecoveryFilesIn(dataDir);
}

/** R1-2 #3: Clean up legacy .applied-* recovery archives (contain API keys) older than maxAgeMs (default 30d). */
export function sweepAgedRecoveryArchivesIn(dir: string, maxAgeMs = 30 * 24 * 60 * 60 * 1000): number {
  let removed = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    if (!name.startsWith("state.json.recovery-") || !name.includes(".applied-")) continue;
    const fullPath = join(dir, name);
    try {
      if (Date.now() - statSync(fullPath).mtimeMs < maxAgeMs) continue;
      unlinkSync(fullPath);
      removed++;
    } catch { /* ignore individual failure */ }
  }
  if (removed > 0) console.log(`[state] Swept ${removed} expired .applied recovery archive(s)`);
  return removed;
}

export function sweepAgedRecoveryArchives(): number {
  return sweepAgedRecoveryArchivesIn(dataDir);
}

// ── 1-4: Sweep leftover .tmp files at startup ──────────────────────────
// Failed atomic renames (e.g. Windows AV locks) can leave state.json.*.tmp containing API keys.
// 10-minute age guard avoids deleting in-flight temp files.
export function sweepStaleStateTempFilesIn(dir: string, stateBasename: string, maxAgeMs = 10 * 60 * 1000): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(`${stateBasename}.`) || !name.endsWith(".tmp")) continue;
    const fullPath = join(dir, name);
    try {
      if (Date.now() - statSync(fullPath).mtimeMs < maxAgeMs) continue;
      unlinkSync(fullPath);
      removed++;
    } catch { /* ignore individual failure */ }
  }
  if (removed > 0) console.log(`[state] Swept ${removed} leftover .tmp file(s)`);
  return removed;
}

export function sweepStaleStateTempFiles(): number {
  return sweepStaleStateTempFilesIn(dataDir, basename(statePath));
}

export function saveState(): void {
  // Cancel any pending throttled save — its work is about to be done by this call.
  if (pendingThrottledSave) {
    clearTimeout(pendingThrottledSave);
    pendingThrottledSave = null;
  }
  if (pendingStatsSave) {
    clearTimeout(pendingStatsSave);
    pendingStatsSave = null;
  }
  // If a save is already in flight, mark that another save is needed; it'll run when
  // the current one completes. Coalesces a burst of saves into at most two writes
  // (current + one trailing) instead of N synchronous serializations.
  if (activeSaveStatePromise) {
    coalescedSaveRequested = true;
    return;
  }
  const run = async (): Promise<void> => {
    try {
      await performStateSave();
    } finally {
      if (coalescedSaveRequested) {
        coalescedSaveRequested = false;
        // Snapshot the latest state — performStateSave reads `state` at call time, so
        // re-running it will pick up any changes that landed during the previous write.
        activeSaveStatePromise = run();
        // Trailing write shares the same fire-and-forget contract: log rejections to console.
        activeSaveStatePromise.catch((err) => console.warn("saveState failed", err));
      } else {
        activeSaveStatePromise = null;
      }
    }
  };
  activeSaveStatePromise = run();
  // Surface unhandled rejections to the console rather than crashing the process —
  // every saveState call is treated as fire-and-forget by the existing call sites.
  activeSaveStatePromise.catch((err) => console.warn("saveState failed", err));
}

/** Used by graceful shutdown paths to ensure the final write completes on disk.
 *  Audit 1-1: Loop until activeSaveStatePromise settles, since coalesced trailing writes
 *  replace the reference in finally. */
export async function flushSaveState(): Promise<void> {
  while (activeSaveStatePromise) {
    const current = activeSaveStatePromise;
    try { await current; } catch { /* already logged */ }
    if (activeSaveStatePromise === current) break; // Guard against infinite loop if reference unchanged
  }
}

/** Synchronous temp+rename slim state.json write, used during startup in loadState. */
export function writeSlimStateJsonSync(data: Partial<State>): void {
  const slimContent = JSON.stringify({ ...data, logs: undefined, conversations: undefined });
  const tempPath = `${statePath}.migrate.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, slimContent);
  try {
    renameSync(tempPath, statePath);
  } catch (err) {
    try { unlinkSync(tempPath); } catch { /* cleanup best-effort */ }
    throw err;
  }
}

/** Synchronous temp+rename slim state.json write immediately after memory migration (S2-b).
 *  Excludes logs, migrated conversations, and deleted memories/nextMemoryId. */
export function writeSlimStateJsonSyncForMemory(data: State): void {
  const convMigrated = Array.isArray(data.appliedMigrations)
    && data.appliedMigrations.includes(CONVERSATIONS_SQLITE_MIGRATION);
  const slimContent = JSON.stringify({
    ...data,
    logs: undefined,
    ...(convMigrated ? { conversations: undefined } : {}),
  });
  const tempPath = `${statePath}.mem-migrate.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tempPath, slimContent);
    renameSync(tempPath, statePath);
  } catch (err) {
    try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
    reportError("persistence", "warn", "Failed to write slim settings file; will retry on next startup", err, "slim_state_failed");
  }
}

