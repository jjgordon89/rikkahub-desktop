// backup/import.ts — Backup import (PC json/zip and Android zip, including Android conversations/files/memories)
// Discipline: Android interop contract (FTS5 shadow table exclusion, MemoryEntity, settings merge, migration constants) is frozen; move as-is.
// Some helpers are temporarily imported via ../server and will be consolidated when splitting api/.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeExtractedTextSidecar } from "../files/index";
import { dirname, extname, join } from "node:path";
import { Database } from "bun:sqlite";
import type { AssistantMemory, Conversation, JsonValue, Message, MessageNode, MessagePart, PcWorkspaceRow, State, StoredFile } from "../foundation/types";
import { guessMimeFromExt, isRecord, mergeById, uniqueStrings } from "../foundation/utils";
import { dataDir, filesDir, skillsDir, statePath } from "../foundation/paths";
import { tempDir } from "../foundation/platform";
import { CONVERSATIONS_SQLITE_MIGRATION, MEMORY_FILE_SPLIT_MIGRATION, saveState, setState, state } from "../persistence/json-store";
import { GLOBAL_MEMORY_ID, memoryStore } from "../memory/index";
import { invalidateContextSnapshots } from "../inference-engine/context-snapshots";
import { clearConvDirtyState, DEFAULT_ASSISTANT_ID, getConversationsDb, loadAllConversationsFromDb, loadConversationNodesFromDb, resetConversationsDbTo, snapshotConversationsDbBeforeImport } from "../conversations";
import { reportError } from "../observability/app-errors";
import { hashFileSha256, rewriteAndroidFileUrlsDeep, rewritePcFileUrlsDeep } from "./file-refs";
import { clearWorkingSet } from "../conversations/working-set";
import { clearAllPendingBroadcasts } from "../api/sse";
import { importSkills } from "../tools";
import { ANDROID_AVATAR_TYPE_TO_PC, copyDirRecursive, rewriteAvatarsInSettings } from "./export";
import { broadcastList, broadcastSettings } from "../api/sse";
import { defaultSettings } from "../app-config/defaults";
import { syncAnalyticsFromSettings } from "../app-config/analytics";
import { FILE_DEDUP_MIGRATION, normalizeState, PROVIDER_REORDER_MIGRATION, PROVIDER_REORDER_MIGRATION_V2 } from "../persistence/state-load";
import { generating } from "../conversations/generation-state";
import { listAllConversationMetas } from "../conversations/read-queries";

// -- B2: Structured import report --
// Skips/degradations during import previously only went to console, leaving users with only success/no-op in UI.
// Aggregate three key degradation categories into structured counts so handlers can surface human-readable warnings
// (matching the export-side X-Export-Warnings mechanism). messageNodesUnreadable elevates previously silent bad-node JSON -> [] skips.
export interface ImportReport {
  filesDeduped: number;
  /** Backup claims a conversation DB, but reading failed (degraded to settings-only restore; conversations skipped). */
  dbReadError: string | null;
  messageNodesUnreadable: number;
}

export function newImportReport(): ImportReport {
  return { filesDeduped: 0, dbReadError: null, messageNodesUnreadable: 0 };
}

/** Translate structured counts into user-readable warnings (only listing degradations that actually occurred). */
export function buildImportWarnings(report: ImportReport): string[] {
  const warnings: string[] = [];
  if (report.dbReadError) {
    warnings.push(`Conversation history import failed: ${report.dbReadError} — degraded to settings-only restore`);
  }
  if (report.messageNodesUnreadable > 0) {
    warnings.push(`${report.messageNodesUnreadable} message(s) skipped due to corrupted data in backup`);
  }
  if (report.filesDeduped > 0) {
    warnings.push(`${report.filesDeduped} attachment(s) matched existing local files and were reused (no duplicate storage)`);
  }
  return warnings;
}

// -- N-5 custom_js import warning --
// custom_js search services execute searchScript/scrapeScript in-process (unsandboxed AsyncFunction in search/index.ts).
// Because settings travel with backup import/export, a malicious backup zip/json is a real social-engineering vector.
// Policy: snapshot existing script signatures before import and only warn for newly added or modified scripts.
export function customJsScriptSignatures(settings: unknown): Map<string, string> {
  const signatures = new Map<string, string>();
  if (!isRecord(settings) || !Array.isArray(settings.searchServices)) return signatures;
  for (const service of settings.searchServices) {
    if (!isRecord(service) || String(service.type ?? "") !== "custom_js") continue;
    const searchScript = String(service.searchScript ?? "").trim();
    const scrapeScript = String(service.scrapeScript ?? "").trim();
    if (!searchScript && !scrapeScript) continue;
    signatures.set(String(service.id ?? ""), String(Bun.hash(`${searchScript}\x00${scrapeScript}`)));
  }
  return signatures;
}

export function customJsImportWarning(beforeSignatures: Map<string, string>, settingsAfter: unknown): string | null {
  const afterSignatures = customJsScriptSignatures(settingsAfter);
  if (afterSignatures.size === 0 || !isRecord(settingsAfter) || !Array.isArray(settingsAfter.searchServices)) return null;
  const names: string[] = [];
  for (const service of settingsAfter.searchServices) {
    if (!isRecord(service)) continue;
    const id = String(service.id ?? "");
    const signature = afterSignatures.get(id);
    if (!signature || beforeSignatures.get(id) === signature) continue;
    names.push(String(service.name ?? "custom_js"));
  }
  if (names.length === 0) return null;
  return `Security notice: This import includes ${names.length} custom JS search script(s) (${names.join(", ")}). They are disabled until you allow them in Settings -> Network -> Search Engines.`;
}

/** Disable custom JS services whose script is new or changed by this import. Existing trusted scripts are left alone. */
export function quarantineImportedCustomJs(beforeSignatures: Map<string, string>, settings: unknown): string[] {
  if (!isRecord(settings) || !Array.isArray(settings.searchServices)) return [];
  const names: string[] = [];
  for (const service of settings.searchServices) {
    if (!isRecord(service) || String(service.type ?? "") !== "custom_js") continue;
    const searchScript = String(service.searchScript ?? "");
    const scrapeScript = String(service.scrapeScript ?? "");
    if (!searchScript && !scrapeScript) continue;
    const id = String(service.id ?? "");
    const signature = String(Bun.hash(`${searchScript}\x00${scrapeScript}`));
    if (beforeSignatures.get(id) === signature) continue;
    service.scriptTrusted = false;
    names.push(String(service.name ?? "custom_js"));
  }
  return names;
}

/** 7-layer merge, layer-3 fix: keyed collections (providers/asrProviders/ttsProviders) do not
 *  unconditionally keep PC on matching id — default providers share fixed UUIDs with Android.
 *  On a fresh PC install, default entries have no apiKey, so raw mergeById(PC, APP) would block
 *  configured mobile keys/models/enabled flags. Rule (same as mergeSearchByType): if id matches
 *  and APP has apiKey while PC does not, adopt APP; if PC has apiKey (or neither does), keep PC;
 *  append APP-only entries. */
export function mergeKeyedCollectionById<T extends { id: string; apiKey?: unknown }>(pcList: T[], appList: T[]): T[] {
  const result = [...pcList];
  const idxById = new Map(result.map((item, i) => [item.id, i] as const));
  for (const appItem of appList) {
    const idx = idxById.get(appItem.id);
    if (idx === undefined) {
      idxById.set(appItem.id, result.length);
      result.push(appItem);
    } else if (String(appItem.apiKey ?? "").trim() && !String(result[idx].apiKey ?? "").trim()) {
      result[idx] = appItem; // APP has key, PC does not -> use APP
    }
  }
  return result;
}

/** Pre-import state.json snapshot (single rolling backup, aligned with conversation DB pre-import.bak).
 *  Restore is full-replace, so this is the only local fallback for settings/provider keys/file ledger.
 *  Snapshot failure only warns and does not block import (best-effort safety net). */
function snapshotStateJsonBeforeImport(): void {
  try {
    if (!existsSync(statePath)) return;
    copyFileSync(statePath, `${statePath}.pre-import.bak`);
    console.log(`[import] Pre-import state.json snapshot written to ${statePath}.pre-import.bak`);
  } catch (err) {
    reportError("backup", "warn", "Pre-import settings snapshot failed; continuing import without local fallback", err, "pre_import_snapshot_failed");
  }
}

/** R4-1(P1): Restore paths must rebuild migration markers. pc-backup.json omits appliedMigrations
 *  (local install history), so normalizeState would lose all markers and re-run one-shot migrations
 *  on next startup. Register migrations whose invariants are guaranteed by restore and seed them
 *  into incoming before normalizeState:
 *  - CONVERSATIONS_SQLITE_MIGRATION: finalizeConversationImport makes the live DB authoritative.
 *  - MEMORY_FILE_SPLIT_MIGRATION: memories are replaced via memoryStore.
 *  - FILE_DEDUP_MIGRATION: attachments are freshly written (already content-deduped on export).
 *  - PROVIDER_REORDER_MIGRATION / V2: backup preserves user provider order; must be seeded before normalizeState.
 *  When adding a new one-shot migration, either register it here if restore satisfies its invariant
 *  or ensure it is idempotent on restored data. */
const RESTORE_GUARANTEED_MIGRATIONS = [
  CONVERSATIONS_SQLITE_MIGRATION,
  MEMORY_FILE_SPLIT_MIGRATION,
  FILE_DEDUP_MIGRATION,
  PROVIDER_REORDER_MIGRATION,
  PROVIDER_REORDER_MIGRATION_V2,
];

function seedRestoreMigrationMarkers(incoming: Partial<State>): void {
  const existing = Array.isArray(incoming.appliedMigrations) ? incoming.appliedMigrations : [];
  incoming.appliedMigrations = uniqueStrings([...existing, ...RESTORE_GUARANTEED_MIGRATIONS]);
}

/** R4-2(P2): Restore is full-replace; on failure, roll back to pre-import state.
 *  Snapshot in-memory state (structuredClone) and memories (exportFlat) before destructive writes
 *  and restore both on error. Live DB needs no manual rollback because resetConversationsDbTo runs
 *  in a single SQLite transaction. Any bytes already copied into files/ are left as orphans for safety
 *  and will be reused by content dedup on subsequent imports. */
function captureRestoreRollbackPoint(): (err: unknown) => void {
  const stateSnapshot = structuredClone(state);
  const memorySnapshot = memoryStore.exportFlat();
  return (err: unknown) => {
    try {
      setState(stateSnapshot);
      memoryStore.importFlatMemories(memorySnapshot, "replace");
      invalidateContextSnapshots();
      saveState();
      broadcastSettings();
      reportError("backup", "error", "Backup restore failed; rolled back to pre-import state", err, "restore_rolled_back");
    } catch (rollbackErr) {
      // Last-resort guard if rollback itself fails: clear staged fields so partially applied
      // backup data is not persisted by a later saveState and imported on next startup.
      delete state.conversations;
      delete state.pcWorkspaces;
      reportError("backup", "error", "Backup restore failed and rollback encountered an error; please restart the app and verify settings and memories", rollbackErr, "restore_rollback_failed");
    }
  };
}

/** 5-1(P0): Safe lower bound for new file IDs during restore — never reset nextFileId.
 *  Local attachments are stored as filesDir/<id>.<ext>; resetting to 1 would overwrite existing bytes.
 *  Compute max(state.nextFileId, ledger max id, disk filename max id) + 1 so new IDs stay monotonic.
 *  filesDirPath is parameterized for regression tests. */
export function nextFileIdSafeFloor(filesDirPath: string = filesDir): number {
  let floor = 1;
  const live = state as State | undefined;
  if (live && typeof live.nextFileId === "number" && live.nextFileId > floor) floor = live.nextFileId;
  for (const entry of Array.isArray(live?.files) ? live.files : []) {
    if (entry && typeof entry.id === "number" && entry.id + 1 > floor) floor = entry.id + 1;
  }
  try {
    for (const name of readdirSync(filesDirPath)) {
      const m = /^(\d+)(?:\.|$)/.exec(name);
      if (!m) continue;
      const candidate = Number(m[1]) + 1;
      if (Number.isFinite(candidate) && candidate > floor) floor = candidate;
    }
  } catch { /* filesDir missing -> rely on in-memory ledger */ }
  return floor;
}

export function applyBackupPayload(body: { state?: Partial<State>; skills?: unknown; files?: unknown } & Partial<State>): ImportReport {
  const report = newImportReport();
  const incoming = body.state ?? body;
  if (!incoming || typeof incoming !== "object" || !incoming.settings) {
    throw new Error("Invalid backup file");
  }
  // Guard: record whether backup explicitly carries conversations. normalizeState normalizes
  // missing to [], and finalize treats an array as a replacement base — without deleting it,
  // a settings-only backup would wipe all conversations. Explicit [] still replaces.
  const hadConversations = Array.isArray(incoming.conversations);
  snapshotStateJsonBeforeImport();
  const rollbackRestore = captureRestoreRollbackPoint();
  try {
    seedRestoreMigrationMarkers(incoming);
    setState(normalizeState(incoming));
    if (!hadConversations) delete state.conversations;
    // Memories: full-replace semantics. normalizeState parsed incoming.memories into state.memories;
    // hand off to memoryStore (replace) and remove from state. Clear pending queue as well.
    const incomingMemories = Array.isArray(state.memories) ? state.memories : [];
    memoryStore.importFlatMemories(incomingMemories, "replace");
    invalidateContextSnapshots();
    delete state.memories;
    delete state.nextMemoryId;
    importSkills(body.skills);
    if (Array.isArray(body.files)) {
      mkdirSync(filesDir, { recursive: true });
      // Legacy JSON backups writing filesDir/<id>.<ext> could overwrite existing local attachments.
      // Prefix disk filenames with a restore batch token for a fresh path while keeping metadata IDs intact.
      const restoreStamp = Date.now();
      for (const file of body.files) {
        if (!isRecord(file) || typeof file.data !== "string") continue;
        const fileId = Number(file.id);
        if (!Number.isFinite(fileId)) continue;
        const ext = extname(String(file.originalName ?? file.name ?? "")) || extname(String(file.path ?? "")) || "";
        const target = join(filesDir, `restored-${restoreStamp}-${fileId}${ext}`);
        writeFileSync(target, Buffer.from(file.data, "base64"));
        state.files = state.files.map((entry) => (entry.id === fileId ? { ...entry, path: target } : entry));
      }
    }
    finalizeConversationImport();
    saveState();
    broadcastSettings();
    broadcastList();
  } catch (err) {
    rollbackRestore(err);
    throw err;
  }
  return report;
}

/**
 * Try to import an Android-format backup ZIP. The Android client (v2.x) produces a ZIP
 * containing `settings.json` + Room database files + `upload/` + `skills/`. PC and Android
 * use different storage layouts (PC: JSON state.json; Android: SQLite via Room), so we can't
 * literally restore the .db files. Instead we cherry-pick the cross-platform-portable bits:
 *
 *   ✓ settings.json → merged into PC settings (providers, search services, assistants,
 *     mode injections, lorebooks, quick messages, display preferences, etc.)
 *   ✓ upload/<file> → copied verbatim into pc-data/files/ and registered in state.files[]
 *     so they're available as attachments by their old filenames
 *   ✓ skills/<...> → copied into pc-data/skills/ so Agent Skills survive the migration
 *   ✗ rikka_hub.db / -wal / -shm → SKIPPED. Reading Room SQLite would require duplicating
 *     Android's schema mapping; conversation history therefore doesn't migrate. The summary
 *     returned to the UI lists what was and wasn't recovered so the user understands.
 *
 * Uses PowerShell's Expand-Archive (ships on every supported Windows) to extract — no
 * extra dependency in the compiled exe.
 */
// PC lossless restore: read `pc-backup.json` (metadata-only state), apply it via
// `applyBackupPayload`, then re-link the actual file bytes from the zip's `upload/<fileName>`
// entries by copying them into pc-data/files/<newId>.<ext> and rewriting state.files[].path.
//
// This preserves conversations + message tree + tool parts + generatedImages + logs that a
// pure-Android-format zip can't carry (Android stores those in SQLite, which PC doesn't have).
// Out-of-memory safety: file bytes are copied with readFileSync→writeFileSync per file, never
// aggregated into a single buffer.
function applyPcBackupFromExtractDir(extractDir: string, pcBackupPath: string): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport } {
  let settingsImported = false;
  let filesImported = 0;
  let skillsImported = 0;
  let conversationsImported = 0;
  let dbReadError: string | null = null;
  let rollbackRestore: ((err: unknown) => void) | null = null;
  const report = newImportReport();
  try {
    const body = JSON.parse(readFileSync(pcBackupPath, "utf-8")) as { state?: Partial<State>; skills?: unknown; files?: unknown } & Partial<State>;
    const incoming = body.state ?? body;
    if (!incoming || typeof incoming !== "object" || !incoming.settings) {
      throw new Error("Invalid pc-backup.json: missing state.settings");
    }
    // Wipe state.files first so we can re-add entries from upload/ with fresh IDs and paths
    // that are valid on THIS machine (the path stored in pc-backup.json points at the source
    // machine's filesystem and would be wrong here).
    // Keep nextFileId monotonic across the existing local ID space (never reset to 1) so re-linked
    // attachments never overwrite existing files on disk.
    snapshotStateJsonBeforeImport();
    rollbackRestore = captureRestoreRollbackPoint();
    const incomingState = { ...(incoming as State), files: [], nextFileId: nextFileIdSafeFloor() } as State;
    seedRestoreMigrationMarkers(incomingState);
    setState(normalizeState(incomingState));
    // Memories: full-replace semantics (PC backup restore). Hand off normalized memories to memoryStore and remove from state.
    const incomingMemories = Array.isArray(state.memories) ? state.memories : [];
    memoryStore.importFlatMemories(incomingMemories, "replace");
    invalidateContextSnapshots();
    delete state.memories;
    delete state.nextMemoryId;
    settingsImported = true;
    if (Array.isArray(incoming.conversations)) {
      conversationsImported = incoming.conversations.length;
    }
    // New-format pc-backup.json omits conversations; they live in the zip's DB.
    // If no DB is found or reading fails, degrade to settings-only (delete state.conversations)
    // so finalize does not touch the live DB. Explicit inline conversations (legacy) still replace.
    if (!Array.isArray(incoming.conversations)) {
      const pcDumpFile = join(extractDir, "pc_conversations.db");
      const dbFile = join(extractDir, "rikka_hub.db");
      // Backup 2.0: prefer native PC dump; fall back to Android rikka_hub.db for older backups.
      // Do not silently fall back if dump reading fails — degrade to settings-only and report.
      if (existsSync(pcDumpFile)) {
        try {
          conversationsImported = importPcConversationsDump(pcDumpFile);
        } catch (dumpErr) {
          dbReadError = dumpErr instanceof Error ? dumpErr.message : String(dumpErr);
          report.dbReadError = dbReadError;
          delete state.conversations;
          reportError("backup", "error", "Failed to read desktop conversation DB from backup; restored settings only", dumpErr, "pc_db_unreadable");
        }
      } else if (existsSync(dbFile)) {
        try {
          conversationsImported = importAndroidConversations(extractDir, dbFile, new Map(), report);
        } catch (dbErr) {
          dbReadError = dbErr instanceof Error ? dbErr.message : String(dbErr);
          report.dbReadError = dbReadError;
          delete state.conversations;
          reportError("backup", "error", "Failed to read mobile conversation DB from backup; restored settings only", dbErr, "android_db_unreadable");
        }
      } else {
        delete state.conversations;
        reportError("backup", "warn", "Backup does not contain a conversation database; restored settings only", undefined, "no_conversation_db");
      }
    }
    // P7: Engine session state (compaction records) is restored inline with conversation rows;
    // legacy pi-sessions/ directories in older backups are ignored.
    importSkills((body as { skills?: unknown }).skills);
    importFontsDirIfPresent(extractDir);
    importGlobalAgentsIfPresent(extractDir);
    // Metadata-driven re-link: locate bytes by backupName (falling back to fileName for legacy backups),
    // allocate a new id, and record oldId -> newId. Content-deduped entries sharing a backupName merge naturally.
    // Unclaimed upload/ files are registered as fallback so no bytes are lost.
    const uploadDir = join(extractDir, "upload");
    const incomingFiles = Array.isArray((incoming as State).files) ? (incoming as State).files : [];
    const oldIdToNewId = new Map<number, number>();
    if (existsSync(uploadDir)) {
      mkdirSync(filesDir, { recursive: true });
      const registerStaged = (entry: string, meta: StoredFile | undefined): number => {
        const srcPath = join(uploadDir, entry);
        const newId = state.nextFileId++;
        const ext = extname(entry) || "";
        const targetPath = join(filesDir, `${newId}${ext}`);
        copyFileSync(srcPath, targetPath); // kernel-level copy so >2GiB files stay off JS heap
        state.files.push({
          id: newId,
          path: targetPath,
          fileName: meta?.fileName ?? entry,
          mime: meta?.mime ?? guessMimeFromExt(ext),
          size: meta?.size ?? statSync(srcPath).size,
        });
        // Legacy extracted text in backup metadata goes to sidecar cache, not ledger; new backups omit it and re-extract on demand.
        if (typeof meta?.extractedText === "string" && meta.extractedText) {
          writeExtractedTextSidecar(newId, meta.extractedText);
        }
        filesImported += 1;
        return newId;
      };
      const newIdByStagedName = new Map<string, number>();
      for (const meta of incomingFiles) {
        if (!meta || typeof meta !== "object") continue;
        const rawName = typeof meta.backupName === "string" && meta.backupName ? meta.backupName : meta.fileName;
        if (typeof rawName !== "string" || !rawName) continue;
        // Backup files are untrusted input: disallow path separators and traversal in zip filenames.
        if (rawName.includes("..") || rawName.includes("/") || rawName.includes("\\")) continue;
        const srcPath = join(uploadDir, rawName);
        if (!existsSync(srcPath) || !statSync(srcPath).isFile()) continue;
        let newId = newIdByStagedName.get(rawName);
        if (newId === undefined) {
          newId = registerStaged(rawName, meta);
          newIdByStagedName.set(rawName, newId);
        }
        if (typeof meta.id === "number") oldIdToNewId.set(meta.id, newId);
      }
      for (const entry of readdirSync(uploadDir)) {
        if (newIdByStagedName.has(entry)) continue;
        if (!statSync(join(uploadDir, entry)).isFile()) continue;
        registerStaged(entry, undefined);
      }
    }
    // Rewrite /api/files/<oldId>/content references in restored conversations/settings/gallery to new IDs.
    if (oldIdToNewId.size > 0) {
      if (Array.isArray(state.conversations)) {
        state.conversations = rewritePcFileUrlsDeep(
          state.conversations as unknown as JsonValue,
          oldIdToNewId,
        ) as unknown as typeof state.conversations;
      }
      state.settings = rewritePcFileUrlsDeep(
        state.settings as unknown as JsonValue,
        oldIdToNewId,
      ) as unknown as typeof state.settings;
      if (Array.isArray(state.generatedImages)) {
        const rewritten = rewritePcFileUrlsDeep(
          state.generatedImages as unknown as JsonValue,
          oldIdToNewId,
        ) as unknown as typeof state.generatedImages;
        state.generatedImages = rewritten.map((img) =>
          typeof img.fileId === "number" && oldIdToNewId.has(img.fileId)
            ? { ...img, fileId: oldIdToNewId.get(img.fileId)! }
            : img,
        );
      }
    }
    // Skills are restored via importSkills() above; count them from the skills array if present.
    if (Array.isArray((body as { skills?: unknown }).skills)) {
      skillsImported = ((body as { skills?: unknown[] }).skills as unknown[]).length;
    }
    finalizeConversationImport();
    saveState();
    broadcastSettings();
    broadcastList();
  } catch (err) {
    console.warn("[import] pc-backup.json apply failed", err);
    rollbackRestore?.(err);
    throw err;
  }
  return { settingsImported, filesImported, skillsImported, conversationsImported, dbReadError, report };
}

export function applyAndroidZipBackupFromPath(zipPath: string): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport } {
  // Caller is expected to have already written the zip to disk (streamed from request.body
  // for the large-file path). We accept a path rather than a Buffer because users have
  // reported backups in the 1-10 GB range — buffering those in JS heap is not feasible.
  const tmpRoot = dirname(zipPath);
  const extractDir = join(tmpRoot, "extracted");
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  if (process.platform === "win32") {
    const script = [
      "Add-Type -AssemblyName System.IO.Compression.FileSystem",
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
    ].join("; ");
    const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
    if (proc.exitCode !== 0) {
      throw new Error(`Failed to extract backup zip: ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 300)}`);
    }
  } else {
    const proc = Bun.spawnSync(["unzip", "-o", zipPath, "-d", extractDir]);
    if (proc.exitCode !== 0) {
      throw new Error(`Failed to extract backup zip: ${new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 300)}`);
    }
  }

  // PC-origin zip fast path: if pc-backup.json exists, this came from a PC export — restore
  // settings + generatedImages + memories + files metadata (from pc-backup.json) and
  // conversations (from rikka_hub.db), then re-link file bytes from upload/. logs/stats are
  // machine-local (in-memory / per-install accumulator) and are NOT carried in the backup.
  // The Android settings.json path below still exists for Android-origin zips, which don't
  // ship pc-backup.json.
  const pcBackupPath = join(extractDir, "pc-backup.json");
  if (existsSync(pcBackupPath)) {
    return applyPcBackupFromExtractDir(extractDir, pcBackupPath);
  }
  // R4-2: Android zip merge path is also wrapped in rollback so partial merges are never left behind.
  const rollbackRestore = captureRestoreRollbackPoint();
  try {
    return applyAndroidOriginZipFromExtractDir(extractDir);
  } catch (err) {
    rollbackRestore(err);
    throw err;
  }
}

function applyAndroidOriginZipFromExtractDir(extractDir: string): { settingsImported: boolean; filesImported: number; skillsImported: number; conversationsImported: number; dbReadError: string | null; report: ImportReport } {
  let settingsImported = false;
  let filesImported = 0;
  let skillsImported = 0;
  let conversationsImported = 0;
  let dbReadError: string | null = null;
  const report = newImportReport();

  // Snapshot state.json before Android zip merge as well.
  snapshotStateJsonBeforeImport();

  const settingsPath = join(extractDir, "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const raw = JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
      // APP -> PC settings merge (7-layer strategy):
      //   1) ...app base: preserves Android-only fields for round-trip export.
      //   2) Scalars (default models, prompts, theme, booleans): adopt APP if PC is null or factory default; else keep PC.
      //   3) Keyed collections (providers/asr/tts): mergeKeyedCollectionById (keep PC if keyed, else adopt keyed APP, append APP-only).
      //      searchServices dedupes by type via mergeSearchByType since IDs are random on both platforms.
      //   4) User content collections (assistants/mcpServers/lorebooks/quickMessages/modeInjections/assistantTags): APP-first mergeById.
      //   5) favoriteModels: string UUID set union.
      //   6) displaySetting / searchCommonOptions: shallow merge; keep PC chatFontFamily.
      //   7) webDav/s3: keep PC if configured, else adopt APP; PC-only fields (proxy/jwt/port/promptOptimize*) always keep PC.
      const pc = state.settings;
      const app = raw as Record<string, JsonValue>;
      const defaults = defaultSettings();
      // Scalar: adopt APP if present and PC is null or still factory default; otherwise keep PC.
      const pick = (key: string): unknown => {
        const pcVal = (pc as unknown as Record<string, unknown>)[key];
        if (!(key in app)) return pcVal;
        const defVal = (defaults as unknown as Record<string, unknown>)[key];
        return pcVal == null || pcVal === defVal ? app[key] : pcVal;
      };
      // searchServices uses random IDs on both platforms, so deduplicate by type:
      // adopt APP if APP has apiKey and PC does not; otherwise keep PC; append APP-only types.
      const mergeSearchByType = (
        pcList: { type?: string; apiKey?: JsonValue; id: string }[],
        appList: { type?: string; apiKey?: JsonValue; id: string }[],
      ) => {
        const result = [...pcList];
        const typeToIdx = new Map<string, number>();
        result.forEach((s, i) => {
          const t = String(s.type ?? "");
          if (t && !typeToIdx.has(t)) typeToIdx.set(t, i);
        });
        for (const appSvc of appList) {
          const t = String(appSvc.type ?? "");
          if (!t) { result.push(appSvc); continue; }
          const idx = typeToIdx.get(t);
          if (idx === undefined) {
            typeToIdx.set(t, result.length);
            result.push(appSvc);
          } else if (String(appSvc.apiKey ?? "").trim() && !String(result[idx].apiKey ?? "").trim()) {
            result[idx] = appSvc; // APP has key, PC does not -> use APP
          }
        }
        return result;
      };
      const mergedSearchServices = mergeSearchByType(
        (Array.isArray(pc.searchServices) ? pc.searchServices : []) as { type?: string; apiKey?: JsonValue; id: string }[],
        (Array.isArray(app.searchServices) ? app.searchServices : []) as { type?: string; apiKey?: JsonValue; id: string }[],
      );
      // searchServiceSelected is an array index. Keep PC index if non-default; if PC is default (0),
      // relocate APP's selected service type in the merged list (falling back to 0).
      const resolveSearchSelected = (): number => {
        if (pc.searchServiceSelected !== defaults.searchServiceSelected) return pc.searchServiceSelected;
        const appIdx = Number(app.searchServiceSelected);
        const appList = (Array.isArray(app.searchServices) ? app.searchServices : []) as { type?: string }[];
        const targetType = String(appList[appIdx]?.type ?? "");
        if (!targetType) return 0;
        const found = mergedSearchServices.findIndex((s) => String(s.type ?? "") === targetType);
        return found >= 0 ? found : 0;
      };
      // displaySetting differs across platforms; shallow merge with identity fallbacks and always keep PC chatFontFamily.
      const pcDisplay = (pc.displaySetting ?? {}) as Record<string, JsonValue>;
      const appDisplay = (app.displaySetting as Record<string, JsonValue> | undefined) ?? {};
      const mergedDisplay: Record<string, JsonValue> = { ...pcDisplay };
      for (const [k, v] of Object.entries(appDisplay)) {
        if (k === "userNickname") {
          if (typeof v === "string" && v.trim()) mergedDisplay.userNickname = v;
        } else if (k === "userAvatar") {
          const avatarType = String((v as Record<string, JsonValue> | null)?.type ?? "");
          if (v && !/\.Dummy$/i.test(avatarType) && avatarType.toLowerCase() !== "dummy") {
            mergedDisplay.userAvatar = v;
          }
        } else if (k === "chatFontFamily") {
          // Font semantics/availability differ across platforms -> keep PC
        } else {
          mergedDisplay[k] = v;
        }
      }
      // WebDavConfig matches on both platforms: keep PC if url is configured, else adopt APP.
      const mergedWebDav = String((pc.webDavConfig as unknown as Record<string, JsonValue> | null)?.url ?? "").trim()
        ? pc.webDavConfig
        : (app.webDavConfig ?? pc.webDavConfig);
      // S3Config matches on both platforms: keep PC if endpoint is configured, else adopt APP.
      const mergedS3 = String((pc.s3Config as unknown as Record<string, JsonValue> | null)?.endpoint ?? "").trim()
        ? pc.s3Config
        : (app.s3Config ?? pc.s3Config);
      const merged = {
        ...app,
        dynamicColor: pick("dynamicColor"),
        themeId: pick("themeId"),
        developerMode: pick("developerMode"),
        enableWebSearch: pick("enableWebSearch"),
        chatModelId: pick("chatModelId"),
        // Fast model: adopt APP 2.4.16+ fastModelId directly, or fall back to titleModelId/suggestionModelId.
        fastModelId: pick("fastModelId") ?? pick("titleModelId") ?? pick("suggestionModelId"),
        // Fast-model feature toggles: adopt APP enableSuggestion when PC is default; always keep PC titleGenerationEnabled.
        enableSuggestion: pick("enableSuggestion"),
        titleGenerationEnabled: pick("titleGenerationEnabled"),
        translateModeId: pick("translateModeId"),
        imageGenerationModelId: pick("imageGenerationModelId"),
        ocrModelId: pick("ocrModelId"),
        compressModelId: pick("compressModelId"),
        translateThinkingBudget: pick("translateThinkingBudget"),
        titlePrompt: pick("titlePrompt"),
        translatePrompt: pick("translatePrompt"),
        suggestionPrompt: pick("suggestionPrompt"),
        ocrPrompt: pick("ocrPrompt"),
        compressPrompt: pick("compressPrompt"),
        selectedASRProviderId: pick("selectedASRProviderId"),
        selectedTTSProviderId: pick("selectedTTSProviderId"),
        assistantId: pick("assistantId"),
        providers: mergeKeyedCollectionById(pc.providers ?? [], (Array.isArray(app.providers) ? app.providers : []) as { id: string }[]),
        searchServices: mergedSearchServices,
        searchServiceSelected: resolveSearchSelected(),
        asrProviders: mergeKeyedCollectionById(pc.asrProviders ?? [], (Array.isArray(app.asrProviders) ? app.asrProviders : []) as { id: string }[]),
        ttsProviders: mergeKeyedCollectionById(pc.ttsProviders ?? [], (Array.isArray(app.ttsProviders) ? app.ttsProviders : []) as { id: string }[]),
        assistants: mergeById((Array.isArray(app.assistants) ? app.assistants : []) as any[], pc.assistants ?? []),
        mcpServers: mergeById((Array.isArray(app.mcpServers) ? app.mcpServers : []) as any[], pc.mcpServers ?? []),
        lorebooks: mergeById((Array.isArray(app.lorebooks) ? app.lorebooks : []) as any[], pc.lorebooks ?? []),
        quickMessages: mergeById((Array.isArray(app.quickMessages) ? app.quickMessages : []) as any[], pc.quickMessages ?? []),
        modeInjections: mergeById((Array.isArray(app.modeInjections) ? app.modeInjections : []) as any[], pc.modeInjections ?? []),
        assistantTags: mergeById((Array.isArray(app.assistantTags) ? app.assistantTags : []) as any[], pc.assistantTags ?? []),
        favoriteModels: Array.from(new Set([
          ...(Array.isArray(pc.favoriteModels) ? pc.favoriteModels : []),
          ...(Array.isArray(app.favoriteModels) ? (app.favoriteModels as string[]) : []),
        ])),
        displaySetting: mergedDisplay,
        searchCommonOptions: {
          ...(pc.searchCommonOptions ?? {}),
          ...((app.searchCommonOptions as Record<string, JsonValue> | undefined) ?? {}),
        },
        webDavConfig: mergedWebDav,
        s3Config: mergedS3,
        proxyConfig: pc.proxyConfig,
        webServerJwtEnabled: pc.webServerJwtEnabled,
        analyticsEnabled: pc.analyticsEnabled,
        preferredPort: pc.preferredPort,
        // workspaceLastPermissionPreset is PC-only; preserve PC value on import.
        workspaceLastPermissionPreset: pc.workspaceLastPermissionPreset,
        promptOptimizeModelId: pc.promptOptimizeModelId,
        promptOptimizePrompt: pc.promptOptimizePrompt,
        // keybindings is PC-only; preserve PC customizations so normalizeState does not reset them.
        keybindings: pc.keybindings,
        // memorySettings is PC-only; preserve PC settings so normalizeState does not override globalEnabled.
        memorySettings: pc.memorySettings,
      } as unknown as State["settings"];
      const adjusted = rewriteAvatarsInSettings(merged, ANDROID_AVATAR_TYPE_TO_PC, "to-pc");
      setState(normalizeState({ ...state, settings: adjusted as State["settings"] }));
      // Android import uses merge semantics; delete normalized [] so finalize does not wipe conversations on settings-only zips.
      delete state.conversations;
      settingsImported = true;
    } catch (err) {
      console.warn("[import] failed to parse Android settings.json", err);
    }
  }

  // Copy upload/ files into pc-data/files/ with fresh ids and register them in state.files.
  // We do this BEFORE importing conversations so that the filename→PC-file-id map is
  // available when rewriting `file://…/upload/<uuid>.png` URLs embedded in message parts —
  // without that rewrite, the imported messages would all show "Failed to load image"
  // because the on-disk file was renamed from `<uuid>.png` to `<numeric-id>.png`.
  const androidFilenameToPcId = new Map<string, number>();
  const uploadDir = join(extractDir, "upload");
  if (existsSync(uploadDir)) {
    mkdirSync(filesDir, { recursive: true });
    // Content dedup: match upload/ files by size + sha256 against existing files and reuse existing IDs.
    const existingBySize = new Map<number, { id: number; path: string }[]>();
    for (const f of state.files) {
      let p = f.path && existsSync(f.path) ? f.path : "";
      if (!p) {
        const ext = extname(f.fileName || "") || extname(f.path || "") || "";
        const fallback = join(filesDir, `${f.id}${ext}`);
        p = existsSync(fallback) ? fallback : "";
      }
      if (!p) continue;
      const size = statSync(p).size;
      const list = existingBySize.get(size) ?? [];
      list.push({ id: f.id, path: p });
      existingBySize.set(size, list);
    }
    const hashCache = new Map<string, string | null>();
    // Stream-hash by path + kernel-level copy to handle >2GiB attachments without hitting Buffer limits.
    const findExistingByContent = (size: number, srcPath: string): number | undefined => {
      const candidates = existingBySize.get(size);
      if (!candidates || candidates.length === 0) return undefined;
      const incomingHash = hashFileSha256(srcPath);
      if (incomingHash === null) return undefined;
      for (const c of candidates) {
        let h = hashCache.get(c.path);
        if (h === undefined) {
          h = hashFileSha256(c.path);
          hashCache.set(c.path, h);
        }
        if (h !== null && h === incomingHash) return c.id;
      }
      return undefined;
    };
    let dedupedFiles = 0;
    for (const entry of readdirSync(uploadDir)) {
      const srcPath = join(uploadDir, entry);
      const stats = statSync(srcPath);
      if (!stats.isFile()) continue;
      const existingId = findExistingByContent(stats.size, srcPath);
      if (existingId !== undefined) {
        androidFilenameToPcId.set(entry, existingId);
        dedupedFiles += 1;
        report.filesDeduped += 1;
        continue;
      }
      const fileId = state.nextFileId++;
      const ext = extname(entry) || "";
      const targetName = `${fileId}${ext}`;
      const targetPath = join(filesDir, targetName);
      copyFileSync(srcPath, targetPath);
      state.files.push({
        id: fileId,
        path: targetPath,
        fileName: entry,
        mime: guessMimeFromExt(ext),
        size: stats.size,
      });
      const list = existingBySize.get(stats.size) ?? [];
      list.push({ id: fileId, path: targetPath });
      existingBySize.set(stats.size, list);
      androidFilenameToPcId.set(entry, fileId);
      filesImported += 1;
    }
    if (dedupedFiles > 0) {
      console.log(`[import] upload dedup: ${dedupedFiles} file(s) matched existing content and were reused`);
    }
  }
  // Rewrite Android file:///.../upload/<name> references in settings (avatars, etc.) to PC URLs after upload registration.
  if (settingsImported && androidFilenameToPcId.size > 0) {
    state.settings = rewriteAndroidFileUrlsDeep(
      state.settings as unknown as JsonValue,
      androidFilenameToPcId,
      { fileSchemeOnly: true },
    ) as unknown as State["settings"];
  }

  importFontsDirIfPresent(extractDir);

  // Conversation history: Android stores them in a Room SQLite db (`rikka_hub.db`) with two
  // tables — ConversationEntity for metadata + message_node for the per-node messages array.
  // We open the file via Bun's native SQLite and rebuild PC's Conversation[] shape, which
  // happens to be a near-1:1 mapping because both sides serialize messages with the same
  // kotlinx.serialization-compatible JSON format. The filename map built from upload/ is
  // passed in so we can rewrite `file://…/upload/<uuid>.png` refs to `/api/files/<id>/content`.
  const dbPath = join(extractDir, "rikka_hub.db");
  if (existsSync(dbPath)) {
    try {
      conversationsImported = importAndroidConversations(extractDir, dbPath, androidFilenameToPcId, report);
      // Keep a copy of the original Android db for re-export. Open it first to
      // checkpoint any WAL data (Android exports with WAL that may contain schema
      // updates like identity_hash changes), then serialize the consolidated db.
      const cachedDbPath = join(dataDir, "rikka_hub_cached.db");
      try {
        const cacheDb = new Database(dbPath, { readonly: true });
        const bytes = cacheDb.serialize();
        cacheDb.close();
        writeFileSync(cachedDbPath, bytes);
      } catch { /* best-effort */ }
    } catch (err) {
      dbReadError = err instanceof Error ? err.message : String(err);
      report.dbReadError = dbReadError;
      console.warn("[import] failed to read Android SQLite database:", dbReadError);
    }
  }

  // skills/ — copy the directory tree verbatim into pc-data/skills/.
  const skillsSrc = join(extractDir, "skills");
  if (existsSync(skillsSrc) && skillsDir) {
    mkdirSync(skillsDir, { recursive: true });
    skillsImported = copyDirRecursive(skillsSrc, skillsDir);
  }

  finalizeConversationImport();
  saveState();
  broadcastSettings();
  broadcastList();

  // Clean up the extracted/ subdir; the caller owns and cleans tmpRoot (which still holds
  // the original streamed zip until they decide to remove the whole thing).
  rmSync(extractDir, { recursive: true, force: true });
  return { settingsImported, filesImported, skillsImported, conversationsImported, dbReadError, report };
}

/**
 * Reads `rikka_hub.db` (Android Room) and reconstructs PC `Conversation[]` entries by
 * joining ConversationEntity with message_node (ordered by node_index). Returns the count
 * of imported conversations.
 *
 * Conversations are merged into `state.conversations` by id — Android UUIDs effectively
 * never collide with PC-generated ones, so this is functionally an append. If the user
 * imports the same backup twice the second import overwrites prior copies (idempotent).
 *
 * The Android-side `messages` column is JSON `List<UIMessage>` serialized by kotlinx, which
 * matches PC's `Message` shape directly (role enum, parts/annotations/usage as JsonValue
 * passthroughs, ISO-string timestamps). We do shape-coercion as a defensive pass — bad rows
 * are skipped, not thrown, so a single corrupt node doesn't lose the rest of the history.
 */
/** Backup 2.0: read native PC conversation dump into staged state.conversations (replace semantics).
 *  FTS is rebuilt by finalize's resetConversationsDbTo. Returns conversation count. */
function importPcConversationsDump(dumpPath: string): number {
  const db = new Database(dumpPath, { readonly: true });
  try {
    const conversations = loadAllConversationsFromDb(db);
    state.conversations = conversations;
    // Format 2: restore pc_workspace rows alongside conversations if the table exists; legacy format 1 dumps skip it.
    const hasWorkspaceTable = db.query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='pc_workspace'",
    ).get();
    if (hasWorkspaceTable) {
      state.pcWorkspaces = db.query("SELECT * FROM pc_workspace").all() as PcWorkspaceRow[];
    }
    return conversations.length;
  } finally {
    try { db.close(); } catch { /* best-effort: handle released on GC */ }
  }
}

/** Android 2.4.2+ backups include fonts/ (custom chat fonts). Pass through to dataDir/fonts for round-trip export. */
function importFontsDirIfPresent(extractDir: string): void {
  const src = join(extractDir, "fonts");
  if (!existsSync(src)) return;
  try {
    const dest = join(dataDir, "fonts");
    mkdirSync(dest, { recursive: true });
    const copied = copyDirRecursive(src, dest);
    console.log(`[import] fonts/ pass-through copied ${copied} file(s)`);
  } catch (err) {
    console.warn("[import] fonts/ pass-through failed (other data unaffected)", err);
  }
}

/** Restore global workspace instructions (engine-neutral) using the same candidate precedence as export (AGENTS.md first). */
function importGlobalAgentsIfPresent(extractDir: string): void {
  const candidates = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
  for (const name of candidates) {
    const src = join(extractDir, name);
    try {
      if (!statSync(src).isFile()) continue;
      copyFileSync(src, join(dataDir, name));
      console.log(`[import] Restored global workspace instructions: ${name}`);
      return;
    } catch { /* missing or copy failed -> try next candidate */ }
  }
}

function importAndroidConversations(extractDir: string, dbPath: string, androidFilenameToPcId: Map<string, number>, report: ImportReport): number {
  // SQLite resolves WAL siblings as `${dbfile}-wal` / `${dbfile}-shm`, but Android exports
  // them with the original (extension-less) database name `rikka_hub-wal` / `rikka_hub-shm`.
  // Without renaming, any uncommitted writes still sitting in the WAL are silently ignored.
  for (const [src, dest] of [
    ["rikka_hub-wal", "rikka_hub.db-wal"],
    ["rikka_hub-shm", "rikka_hub.db-shm"],
  ]) {
    const s = join(extractDir, src);
    const d = join(extractDir, dest);
    if (existsSync(s) && !existsSync(d)) {
      try { renameSync(s, d); } catch (err) { console.warn(`[import] WAL rename failed: ${err}`); }
    }
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    // Use dynamic column access (SELECT *) so we don't blow up on older Android schemas
    // missing a column. Defaults are applied per-field below.
    const convRows = db.query("SELECT * FROM ConversationEntity").all() as Record<string, unknown>[];
    const nodeStmt = db.query("SELECT * FROM message_node WHERE conversation_id = ? ORDER BY node_index ASC");

    let imported = 0;
    // DB-first + B1: if state.conversations is staged (PC zip restore), use it as replacement base;
    // otherwise (Android zip merge) stream-merge per conversation using lightweight metadata to avoid loading all nodes into RAM.
    const mergeDb = getConversationsDb();
    const hasStaging = Array.isArray(state.conversations);
    const stagingList = hasStaging ? (state.conversations as Conversation[]) : null;
    const stagingIndexById = new Map<string, number>();
    stagingList?.forEach((conv, i) => stagingIndexById.set(conv.id, i));
    // Order existing conversations by updateAt desc as base slots; overwrite matching IDs in place.
    const liveMetas = hasStaging ? [] : mergeDb ? listAllConversationMetas(mergeDb) : [];
    liveMetas.sort((a, b) => b.updateAt - a.updateAt);
    const liveIndexById = new Map<string, number>();
    liveMetas.forEach((meta, i) => liveIndexById.set(meta.id, i));
    const overwrittenLiveIndex = new Set<number>();
    const merged: Conversation[] = hasStaging
      ? (stagingList as Conversation[])
      : liveMetas.map((meta) => ({ ...meta, messages: [] }));

    for (const row of convRows) {
      const convId = String(row.id ?? "");
      if (!convId) continue;

      const nodeRows = nodeStmt.all(convId) as Record<string, unknown>[];
      const messageNodes: MessageNode[] = nodeRows.map((node) => {
        const rawMessages = typeof node.messages === "string" ? node.messages : "[]";
        let parsed: unknown[] = [];
        try {
          const decoded = JSON.parse(rawMessages);
          if (Array.isArray(decoded)) parsed = decoded;
        } catch {
          // B2: count unreadable node JSON instead of silently dropping it.
          parsed = [];
          report.messageNodesUnreadable += 1;
        }
        const messages: Message[] = parsed
          .map(normalizeAndroidMessage)
          .filter((m): m is Message => m !== null)
          .map((m) => ({
            ...m,
            // Walk parts deeply and rewrite any Android upload paths into PC file refs. Done
            // per-message so a corrupted node only affects itself, not the whole conversation.
            parts: rewriteAndroidFileUrlsDeep(m.parts, androidFilenameToPcId) as MessagePart[],
          }));
        return {
          id: String(node.id ?? Bun.randomUUIDv7()),
          messages,
          selectIndex: typeof node.select_index === "number" ? node.select_index : 0,
        };
      });

      let chatSuggestions: string[] = [];
      try {
        const decoded = JSON.parse(typeof row.suggestions === "string" ? row.suggestions : "[]");
        if (Array.isArray(decoded)) chatSuggestions = decoded.filter((x): x is string => typeof x === "string");
      } catch { /* keep empty */ }

      // Android per-conversation injection binding columns (mode_injection_ids/lorebook_ids, JSON array strings).
      const parseIdArray = (value: unknown): string[] => {
        try {
          const decoded = JSON.parse(typeof value === "string" && value ? value : "[]");
          return Array.isArray(decoded) ? decoded.map((v) => String(v)) : [];
        } catch {
          return [];
        }
      };
      const conv: Conversation = {
        id: convId,
        assistantId: String(row.assistant_id ?? DEFAULT_ASSISTANT_ID) || DEFAULT_ASSISTANT_ID,
        systemPrompt: row.custom_system_prompt ? String(row.custom_system_prompt) : null,
        title: String(row.title ?? ""),
        messages: messageNodes,
        chatSuggestions,
        isPinned: row.is_pinned === 1 || row.is_pinned === true,
        createAt: Number(row.create_at ?? Date.now()),
        updateAt: Number(row.update_at ?? Date.now()),
        modeInjectionIds: parseIdArray(row.mode_injection_ids),
        lorebookIds: parseIdArray(row.lorebook_ids),
      };

      const existingIdx = stagingIndexById.get(conv.id) ?? liveIndexById.get(conv.id);
      if (existingIdx !== undefined) {
        merged[existingIdx] = conv; // overwrite matching id in place (idempotent re-import)
        if (!hasStaging) overwrittenLiveIndex.add(existingIdx);
      } else {
        merged.push(conv); // append backup-only entry; sorted by updateAt desc at the end
      }
      imported += 1;
    }

    // Backfill untouched existing conversations on demand and sort by updateAt desc.
    if (!hasStaging) {
      for (let i = 0; i < liveMetas.length; i++) {
        if (overwrittenLiveIndex.has(i)) continue;
        merged[i] = { ...merged[i], messages: mergeDb ? loadConversationNodesFromDb(mergeDb, liveMetas[i].id) : [] };
      }
      merged.sort((a, b) => b.updateAt - a.updateAt);
    }
    // Re-sort by updateAt desc so the imported conversations land in the natural "most
    // recent first" order alongside any PC-side conversations the user already had.
    state.conversations = merged;

    // Assistant memories: merge Android MemoryEntity rows into memoryStore deduped by (assistantId, content).
    // Silently skip if MemoryEntity table does not exist (older APP or empty DB).
    try {
      const memoryRows = db.query("SELECT assistant_id, content FROM MemoryEntity").all() as Record<string, unknown>[];
      const flat: AssistantMemory[] = memoryRows.map((row) => ({
        id: 0,
        assistantId: String(row.assistant_id ?? GLOBAL_MEMORY_ID) || GLOBAL_MEMORY_ID,
        content: String(row.content ?? ""),
        createdAt: 0,
        updatedAt: 0,
      }));
      memoryStore.importFlatMemories(flat, "merge");
      invalidateContextSnapshots();
    } catch (err) {
      console.warn("[import] failed to read MemoryEntity table:", err);
    }
    return imported;
  } finally {
    db.close();
  }
}

/**
 * Defensive shape-coercion from Android UIMessage JSON to PC Message. Bad rows return null
 * (caller filters). Role enum is whitelisted to PC's 4 known values; anything else falls
 * back to "USER" rather than producing an unrecognized role.
 */
function normalizeAndroidMessage(raw: unknown): Message | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const role = typeof r.role === "string" ? r.role.toUpperCase() : "USER";
  const allowedRoles: Message["role"][] = ["USER", "ASSISTANT", "SYSTEM", "TOOL"];
  const mappedRole: Message["role"] = (allowedRoles as string[]).includes(role)
    ? (role as Message["role"])
    : "USER";
  return {
    id: typeof r.id === "string" ? r.id : Bun.randomUUIDv7(),
    role: mappedRole,
    parts: Array.isArray(r.parts) ? (r.parts as MessagePart[]) : [],
    annotations: Array.isArray(r.annotations) ? (r.annotations as JsonValue[]) : [],
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    finishedAt: typeof r.finishedAt === "string" ? r.finishedAt : null,
    modelId: typeof r.modelId === "string" ? r.modelId : null,
    usage: (r.usage ?? null) as JsonValue | null,
    translation: typeof r.translation === "string" ? r.translation : null,
  };
}

/** Finalize backup import: abort all streams, clear dirty state, reset live DB from staged
 *  state.conversations, and clear staged fields and working set to prevent stale writes/reads. */
function finalizeConversationImport(): void {
  // Abort all streams manually without persisting since the live DB is about to be replaced
  for (const conversationId of Array.from(generating.keys())) {
    generating.get(conversationId)?.abort();
  }
  generating.clear();
  clearConvDirtyState();
  // Only reset live DB when staged conversations exist (settings-only Android zips leave live DB untouched).
  if (Array.isArray(state.conversations)) {
    snapshotConversationsDbBeforeImport();
    // Reset workspaces (dump format 2) in the same transaction as conversations.
    resetConversationsDbTo(state.conversations, state.pcWorkspaces);
    delete state.conversations; // clear transient staging field after use
    delete state.pcWorkspaces;
  }
  clearWorkingSet();
  // R2-4: clear pending node broadcasts so pre-import stale frames are not emitted.
  clearAllPendingBroadcasts();
}

/** Stream an HTTP response body to a temp file (no in-JS-memory buffering) and route the
 *  saved file through applyAndroidZipBackupFromPath / applyBackupPayload as appropriate.
 *  Used by s3Restore + webDavRestore. Mirrors the local data/import streaming-path so
 *  multi-GB backups can be restored from cloud the same way they can from a local picker. */
export async function streamResponseToTempAndRestore(response: Response, fileName: string, onProgress?: (message: string, percent?: number) => void): Promise<void> {
  const tmpRoot = join(tempDir(), `rikkahub-restore-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(tmpRoot, { recursive: true });
  const sanitized = fileName.replace(/[^A-Za-z0-9._\-]/g, "_") || "backup.zip";
  const onDiskName = sanitized.toLowerCase().endsWith(".zip") || sanitized.toLowerCase().endsWith(".json")
    ? sanitized
    : `${sanitized}.zip`;
  const onDiskPath = join(tmpRoot, onDiskName);
  const customJsBefore = customJsScriptSignatures(state.settings);
  try {
    const body = response.body;
    if (!body) throw new Error("Empty response body");
    const totalSize = Number(response.headers.get("Content-Length") || "0");
    let downloaded = 0;
    const writer = Bun.file(onDiskPath).writer();
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(value);
        downloaded += value.length;
        if (totalSize > 0) {
          const pct = Math.round(downloaded / totalSize * 100);
          onProgress?.(`Downloading (${pct}%)`, pct);
        }
      }
    } finally {
      await writer.end();
    }
    onProgress?.("Importing data...");
    const magic = new Uint8Array(await Bun.file(onDiskPath).slice(0, 4).arrayBuffer());
    const isZip = magic.length >= 4 && magic[0] === 0x50 && magic[1] === 0x4B && magic[2] === 0x03 && magic[3] === 0x04;
    // B2: Persist structured degradation report to settings.lastRestoreReport for SSE push to UI.
    let report = newImportReport();
    let restoreSource = "";
    if (isZip) {
      report = applyAndroidZipBackupFromPath(onDiskPath).report;
      restoreSource = "cloud-zip";
    } else {
      report = applyBackupPayload(JSON.parse(readFileSync(onDiskPath, "utf-8")));
      restoreSource = "cloud-json";
    }
    state.settings = { ...state.settings, lastRestoreReport: { finishedAt: new Date().toISOString(), source: restoreSource, ...report } };
    quarantineImportedCustomJs(customJsBefore, state.settings);
    syncAnalyticsFromSettings(state.settings);
    saveState();
    broadcastSettings();
    const customJsWarning = customJsImportWarning(customJsBefore, state.settings);
    if (customJsWarning) {
      console.warn(`[restore] ${customJsWarning}`);
      onProgress?.(customJsWarning);
    }
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}
