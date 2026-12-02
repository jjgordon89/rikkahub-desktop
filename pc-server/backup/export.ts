// backup/export.ts — PC backup export (zip packaging, Android rikka_hub.db generation, avatar type conversion)
// Rule: Android interop contract (enum filtering, avatar FQN conversion, backup zip layout) is frozen; move verbatim only.
// Some helpers (updateSettings, etc.) are still imported via ../server and will converge when splitting api/.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { Database } from "bun:sqlite";
import type { JsonValue } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import {
  ANDROID_ASR_PROVIDER_TYPES,
  ANDROID_MESSAGE_PART_TYPES,
  ANDROID_TTS_PROVIDER_TYPES,
} from "../foundation/types/android-contract";
import { isRecord, safeJsonStringify } from "../foundation/utils";
import { dataDir, filesDir, skillsDir } from "../foundation/paths";
import { isWindowsReservedName } from "../foundation/windows-names";
import { reportError } from "../observability/app-errors";
import { tempDir } from "../foundation/platform";
import { state } from "../persistence/json-store";
import { GLOBAL_MEMORY_ID, memoryStore } from "../memory/index";
import { DEFAULT_ASSISTANT_ID, collectConversationReferencedFileIds, exportPcConversationsDump, flushConvDirtyNow, getConversationsDb, loadConversationNodesFromDb } from "../conversations";
import { listAllConversationMetas } from "../conversations/read-queries";
import { collectPcFileRefs, hashFileSha256 } from "./file-refs";
import { createZipFromDirectory } from "./zip";
import { adaptWorkspaceToolPartForAndroid } from "./workspace-android-export";
import androidSchemaV24 from "./android-schema-v24.json";
import { exportSkills } from "../tools";
import { normalizeMcpHeaders } from "../tools/mcp-headers";

export function copyDirRecursive(src: string, dest: string): number {
  let count = 0;
  for (const entry of readdirSync(src)) {
    const srcPath = join(src, entry);
    const destPath = join(dest, entry);
    const stats = statSync(srcPath);
    if (stats.isDirectory()) {
      mkdirSync(destPath, { recursive: true });
      count += copyDirRecursive(srcPath, destPath);
    } else {
      copyFileSync(srcPath, destPath); // 5-7: kernel-level copy; >2GiB stays off the JS heap
      count += 1;
    }
  }
  return count;
}

// Strip model modalities unrecognized by mobile (AUDIO/VIDEO/DOCUMENT) on export.
// Mobile's Modality enum only has TEXT/IMAGE; kotlinx.serialization throws SerializationException
// on these three values, breaking the entire settings restore (Issue #11).
// Also, LLMs have no 'DOCUMENT' modality and neither PC nor mobile supports audio/video chat yet.
// Pure function: deep copy, never mutates runtime state.settings, only sanitizes backup output.
const BACKUP_INCOMPATIBLE_MODALITIES = new Set(["AUDIO", "VIDEO", "DOCUMENT"]);

function sanitizeModelModalitiesForExport(settings: Settings): Settings {
  return {
    ...settings,
    providers: (settings.providers ?? []).map((provider) => ({
      ...provider,
      models: (provider.models ?? []).map((modelItem) => {
        const filterMods = (mods: string[] | undefined): string[] => {
          const cleaned = (mods ?? []).filter(
            (m) => !BACKUP_INCOMPATIBLE_MODALITIES.has(String(m).toUpperCase()),
          );
          return cleaned.length ? cleaned : ["TEXT"];
        };
        return {
          ...modelItem,
          inputModalities: filterMods(modelItem.inputModalities),
          outputModalities: filterMods(modelItem.outputModalities),
        };
      }),
    })),
  };
}

// Backup payload that does NOT base64-inline file bytes — file data lives in
// the surrounding zip's `upload/<displayName>` entries, and only file metadata (id, fileName,
// mime, size) survives the JSON round-trip. This is the format used inside
// `pc-backup.json` of a zip backup, and is the only OOM-safe path for users with multi-GB
// of attachments (inlining base64 file bytes can easily push a couple GB of files into
// a JS string, blowing the V8 heap limit).
export function backupPayloadMetadataOnly(settingsOverride?: Settings, backupNameById?: Map<number, string>) {
  const settings = settingsOverride ?? state.settings;
  return {
    version: 2,
    app: "RikkaHub PC",
    exportedAt: new Date().toISOString(),
    // Exclude conversations from pc-backup.json — they're exported as rikka_hub.db now.
    // Including them here caused OOM crashes for users with large imported Android histories.
    state: {
      settings,
      generatedImages: state.generatedImages,
      // backupName = actual filename inside zip upload/ (after dedup/collision avoidance); restore relinks original id via this.
      files: state.files.map((file) =>
        backupNameById?.has(file.id) ? { ...file, backupName: backupNameById.get(file.id) } : file,
      ),
      memories: memoryStore.exportFlat(),
    },
    skills: exportSkills(),
    // Batch 5: removed legacy top-level files[] duplicate — completely redundant with state.files (doubles
    // full text when extractedText is present); zip restore only reads state.files. Legacy JSON backups
    // with top-level base64 files are produced by a separate export path and remain unaffected.
  };
}

// kotlinx.serialization uses the FQN of @Serializable subclasses as the polymorphic
// discriminator value (no @SerialName annotation on Avatar.Dummy / Emoji / Image, so the
// FQN is the default). PC internally uses short names — "dummy"/"emoji"/"image" — for
// brevity in the UI code paths. When we hand off settings.json to Android we must rewrite
// the avatar.type field to the FQN form, otherwise Android's BackupVM crashes with
// "Serializer for subclass 'dummy' is not found in the polymorphic scope of 'Avatar'".
// Same transform is applied in reverse when we import an Android-origin settings.json.
export const PC_AVATAR_TYPE_TO_ANDROID: Record<string, string> = {
  dummy: "me.rerere.rikkahub.data.model.Avatar.Dummy",
  emoji: "me.rerere.rikkahub.data.model.Avatar.Emoji",
  image: "me.rerere.rikkahub.data.model.Avatar.Image",
  url: "me.rerere.rikkahub.data.model.Avatar.Image",
};

export const ANDROID_AVATAR_TYPE_TO_PC: Record<string, string> = Object.fromEntries(
  Object.entries(PC_AVATAR_TYPE_TO_ANDROID).map(([pc, android]) => [android, pc]),
);

export function mapAvatarType(value: JsonValue, mapping: Record<string, string>): JsonValue {
  if (!isRecord(value)) return value;
  const type = String(value.type ?? "");
  if (!type || !mapping[type]) return value;
  return { ...value, type: mapping[type] };
}

/** Direction-aware settings transformation.
 *  - "to-android" (default, PC->APP export): map avatar + strip PC-only fields + lowercase
 *    role/reasoningLevel + fill empty UUIDs with random ones. Stripping is a hard requirement
 *    of Android kotlinx.serialization (rejects unknown PC-only fields and empty UUID strings).
 *  - "to-pc" (APP->PC import): only map avatar (Android FQN -> PC short format). Do not strip,
 *    fill UUIDs, or touch role — PC accepts null/uppercase, and PC-only fields (proxyConfig /
 *    preferredPort / fonts / assistant mcpToolOverrides, etc.) must be preserved verbatim,
 *    otherwise an import would wipe PC proxy/port/font/MCP overrides and turn null chatModelId
 *    into a nonexistent random UUID. */
export function rewriteAvatarsInSettings(settings: any, mapping: Record<string, string>, direction: "to-android" | "to-pc" = "to-android"): any {
  if (!isRecord(settings)) return settings;
  const stripPcOnly = direction === "to-android";
  const copy: any = { ...settings };
  if (Array.isArray(copy.assistants)) {
    copy.assistants = copy.assistants.map((a: any) => {
      if (!isRecord(a)) return a;
      const fixed: any = { ...a };
      if (fixed.avatar) fixed.avatar = mapAvatarType(fixed.avatar, mapping);
      if (stripPcOnly) {
        // reasoningLevel: PC uses "AUTO", Android expects "auto"
        if (typeof fixed.reasoningLevel === "string") fixed.reasoningLevel = fixed.reasoningLevel.toLowerCase();
        // Topic 3 A-1: normalize preset messages to Android UIMessage shape; see toAndroidPresetMessage.
        if (Array.isArray(fixed.presetMessages)) {
          fixed.presetMessages = fixed.presetMessages.map(toAndroidPresetMessage);
        }
        // Strip PC-only assistant fields that Android doesn't have.
        // Android alignment batch 6: allowConversationSystemPrompt is now an official Android field (Assistant.kt);
        // stop stripping it — previously stripping reset per-conversation system prompt toggles to false.
        delete fixed.mcpToolOverrides;
      }
      return fixed;
    });
  }
  // MCP headers: Android McpCommonOptions.headers is List<Pair<String,String>> and only accepts {first,second}.
  // Legacy [["k","v"]] tuples from older settings pages break Android settings decoding; normalize on export.
  if (stripPcOnly && Array.isArray(copy.mcpServers)) {
    copy.mcpServers = copy.mcpServers.map((server: any) =>
      isRecord(server) && isRecord(server.commonOptions)
        ? { ...server, commonOptions: { ...server.commonOptions, headers: normalizeMcpHeaders(server.commonOptions.headers) } }
        : server,
    );
  }
  // modeInjections role: PC uses "USER", Android expects "user"
  if (stripPcOnly && Array.isArray(copy.modeInjections)) {
    copy.modeInjections = copy.modeInjections.map((mi: any) =>
      isRecord(mi) && typeof mi.role === "string" ? { ...mi, role: mi.role.toLowerCase() } : mi,
    );
  }
  if (isRecord(copy.displaySetting)) {
    const displaySetting = { ...(copy.displaySetting as Record<string, JsonValue>) };
    if (displaySetting.userAvatar) {
      displaySetting.userAvatar = mapAvatarType(displaySetting.userAvatar, mapping);
    }
    if (stripPcOnly) {
      // Strip PC-only displaySetting fields that Android can't deserialize:
      // - chatFontFamilyCss: PC-only CSS field
      // - uiFontSize / chatFontSize: PC-only font size fields
      // - themeMode/colorTheme/userThemes/language: Topic 8, authoritative storage for UI theme & language
      //   (migrated from localStorage to prevent loss across port/origin changes)
      const pcOnlyDisplayFields = [
        "chatFontFamilyCss", "uiFontSize", "chatFontSize", "chatInputHeight",
        "themeMode", "colorTheme", "userThemes", "language",
      ];
      for (const field of pcOnlyDisplayFields) {
        if (field in displaySetting) delete displaySetting[field];
      }
      // Android alignment batch 6: only strip chatFontFamily values outside Android's enum (PC freeform names/empty);
      // keep valid enum values (PreferencesStore.kt ChatFontFamily SerialName) so APP serif/monospace
      // choices survive a PC round-trip without reverting to default.
      const androidChatFontFamilies = new Set(["default", "serif", "monospace", "custom"]);
      if ("chatFontFamily" in displaySetting && !androidChatFontFamilies.has(String(displaySetting.chatFontFamily))) {
        delete displaySetting.chatFontFamily;
      }
    }
    copy.displaySetting = displaySetting;
  }
  if (stripPcOnly) {
    // Strip PC-only top-level fields
    delete copy.proxyConfig;
    delete copy.preferredPort;
    delete copy.keybindings;
    // webPasswordHash is a PC-only sensitive field (derived access password hash): APP has no such concept
    // and secrets should not enter cross-platform backups. Kept in pc-backup (PC->PC); see api/auth.ts.
    delete copy.webPasswordHash;
    // shellPath is a machine-specific bash path, meaningless across machines/APP; carrying it over would
    // break bash on the target (getShellConfig throws on missing customShellPath), so strip it for auto-detection.
    delete copy.shellPath;
    // PC-only security opt-in for custom_js execution (subprocess gate); Android has its own runtime.
    delete copy.enableCustomJsExecution;
    // Topic 3 S-1 (see filterSearchServicesForAndroid): filter PC-only search services and fix selected index;
    // if all are filtered out, delete the key so Android uses its default (avoiding empty-list out-of-bounds).
    if (Array.isArray(copy.searchServices)) {
      const filtered = filterSearchServicesForAndroid(copy.searchServices, copy.searchServiceSelected);
      if (filtered.services.length !== copy.searchServices.length) {
        if (filtered.services.length === 0) {
          delete copy.searchServices;
          delete copy.searchServiceSelected;
        } else {
          copy.searchServices = filtered.services;
          copy.searchServiceSelected = filtered.selectedIndex;
        }
      }
    }
    // C3: TTS/ASR provider allowlist sanitization — drop entries whose type is not in the vendored Android set
    // (otherwise polymorphic decoding of TTSProviderSetting/ASRProviderSetting fails the entire settings restore).
    // Currently both sides match verbatim; this guards future PC-first additions. Relocate selected id to first survivor.
    if (Array.isArray(copy.ttsProviders)) {
      const before = copy.ttsProviders;
      const kept = filterTtsProvidersForAndroid(before);
      if (kept.length !== before.length) {
        copy.ttsProviders = kept;
        const sel = String(copy.selectedTTSProviderId ?? "");
        copy.selectedTTSProviderId = kept.some((p) => isRecord(p) && String(p.id) === sel)
          ? sel
          : (isRecord(kept[0]) ? String(kept[0].id ?? "") : "");
      }
    }
    if (Array.isArray(copy.asrProviders)) {
      const before = copy.asrProviders;
      const kept = filterAsrProvidersForAndroid(before);
      if (kept.length !== before.length) {
        copy.asrProviders = kept;
        const sel = String(copy.selectedASRProviderId ?? "");
        copy.selectedASRProviderId = kept.some((p) => isRecord(p) && String(p.id) === sel)
          ? sel
          : (isRecord(kept[0]) ? String(kept[0].id ?? "") : "");
      }
    }
    // Subscription provider OAuth credentials (plan §3 decision 4): refresh tokens are long-lived secrets
    // and must not leak into mobile zips. Strip authMode/oauth but keep the provider row so chatModelId/
    // favoriteModels remain resolvable (appears as 'no API key' on APP). Kept in pc-backup (PC->PC).
    if (Array.isArray(copy.providers)) {
      copy.providers = copy.providers.map((p: any) => {
        if (!isRecord(p) || (p.authMode === undefined && p.oauth === undefined)) return p;
        const stripped = { ...p };
        delete stripped.authMode;
        delete stripped.oauth;
        return stripped;
      });
    }
    // Fast model convergence: PC internally uses fastModelId (matching APP). Clean up pre-2.4.16 legacy
    // titleModelId / suggestionModelId before export — newer Android Settings removed them and rejects
    // unknown keys (state-load cleans normal paths; this catches merge/legacy leftovers).
    delete copy.titleModelId;
    delete copy.suggestionModelId;
    // Fix empty-string UUID fields — Android's Uuid deserializer rejects ""
    const uuidFields = ["chatModelId", "fastModelId", "translateModeId", "imageGenerationModelId", "ocrModelId", "compressModelId", "assistantId", "selectedTTSProviderId", "selectedASRProviderId"];
    for (const field of uuidFields) {
      if (field in copy && (copy[field] === "" || copy[field] === null || copy[field] === undefined)) {
        copy[field] = crypto.randomUUID();
      }
    }
  }
  return copy;
}

// ── Topic 3 Batch 2: PC->APP message/settings contract helpers ─────────────
// Android JsonInstant has no coerceInputValues: explicit null on non-null fields (even with defaults)
// or unknown discriminators on sealed classes throw SerializationException; settings restore fails
// outright, and ConversationRepository.loadMessageNodes has zero tolerance (one bad message bricks the chat).
// All helpers below are pure functions operating only on export output; PC internal data is untouched.

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** PC-only search service discriminators (types absent from Android me.rerere.search.SearchService.kt).
 *  Incident note (2026-07-28): custom_js was mistakenly listed here — it is actually an official Android
 *  type (CustomJsOptions, all fields defaulted, fully compatible), and filtering silently dropped user configs.
 *  Lesson: compatibility classification must go through android-contract-sync.test.ts.
 *  Currently all PC-creatable service types are known to Android -> set is empty; mechanism retained. */
export const PC_ONLY_SEARCH_SERVICE_TYPES: ReadonlySet<string> = new Set<string>();

/** PC-only message part discriminators. 'loading' is a pre-first-token placeholder normally removed
 *  on the first delta, but crashes/power loss can leave it persisted; Android UIMessagePart lacks it
 *  and would fail to open the conversation (A-3, same family as A-2 annotations). */
export const PC_ONLY_MESSAGE_PART_TYPES: ReadonlySet<string> = new Set(["loading"]);

/** S-1 mechanism: filter search services by PC-only denylist and relocate selected index (denylist
 *  rather than allowlist so future Android types survive PC round-trips). pcOnlyTypes is injectable for tests. */
export function filterSearchServicesForAndroid(
  services: unknown[],
  selectedIndex: unknown,
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_SEARCH_SERVICE_TYPES,
): { services: unknown[]; selectedIndex: number } {
  const selected = services[Number(selectedIndex) || 0];
  const kept = services.filter((svc) => !(isRecord(svc) && pcOnlyTypes.has(String(svc.type))));
  const idx = kept.indexOf(selected);
  return { services: kept, selectedIndex: idx >= 0 ? idx : 0 };
}

/** C3 fallback: downgrade message parts unknown to Android into placeholder text parts instead of
 *  sending them verbatim (which causes SerializationException in older APP UIMessagePart decoding).
 *  Preserves original type name + readable summary so mobile users see a placeholder. */
export function downgradeUnknownPartForAndroid(part: Record<string, unknown>): Record<string, unknown> {
  const type = String(part.type ?? "unknown");
  const summary =
    typeof part.text === "string" && part.text.trim() ? part.text
    : typeof (part as { reasoning?: unknown }).reasoning === "string" && String((part as { reasoning?: unknown }).reasoning).trim() ? String((part as { reasoning?: unknown }).reasoning)
    : typeof part.toolName === "string" ? `[Tool call ${part.toolName}]`
    : typeof part.url === "string" ? `[Attachment ${part.url}]`
    : "";
  return { type: "text", text: `[This content (${type}) is not yet supported in the mobile app]${summary ? `\n${summary}` : ""}` };
}

/** A-3 + C3: export-direction message part sanitization — dual gate (denylist drop + allowlist downgrade).
 *  1. PC-only denylist (loading placeholder): drop (no information).
 *  2. Malformed objects missing discriminator: drop (crashes Android polymorphic decoding).
 *  3. Unknown discriminators outside vendored Android set: downgrade to placeholder text part.
 *  Android-known types pass through unchanged. */
export function filterMessagePartsForAndroid(
  parts: unknown[],
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_MESSAGE_PART_TYPES,
  counter?: { downgraded: number },
): unknown[] {
  return parts
    .filter((p) => isRecord(p) && typeof p.type === "string" && !pcOnlyTypes.has(p.type))
    .map((p) => {
      if (ANDROID_MESSAGE_PART_TYPES.has(String((p as Record<string, unknown>).type))) return p;
      if (counter) counter.downgraded += 1;
      return downgradeUnknownPartForAndroid(p as Record<string, unknown>);
    });
}

/** PC-only message annotation discriminators (Android UIMessageAnnotation only has url_citation;
 *  model_call_error written on PC generation failure would brick Android chats). pi-fidelity (P7
 *  block/thinking-signature fidelity) and steered (lightweight PC UI marker) must also be stripped. */
export const PC_ONLY_ANNOTATION_TYPES: ReadonlySet<string> = new Set(["model_call_error", "pi-fidelity", "compaction_boundary", "steered"]);

/** A-2: export-direction annotation sanitization. Keep only annotations with a string discriminator
 *  that is not PC-only; malformed legacy objects and PC-only types crash Android decoding. */
export function filterAnnotationsForAndroid(
  annotations: unknown,
  pcOnlyTypes: ReadonlySet<string> = PC_ONLY_ANNOTATION_TYPES,
): unknown[] {
  if (!Array.isArray(annotations)) return [];
  return annotations.filter(
    (a) => isRecord(a) && typeof a.type === "string" && !pcOnlyTypes.has(a.type),
  );
}

/** C3: export-direction TTS provider sanitization — filter out types not in vendored Android set
 *  (otherwise older APP TTSProviderSetting polymorphic decoding fails settings restore). Currently
 *  all 12 providers match verbatim; defense-in-depth for future PC-first additions. Caller relocates selected id. */
export function filterTtsProvidersForAndroid(providers: unknown): unknown[] {
  if (!Array.isArray(providers)) return [];
  return providers.filter((p) => isRecord(p) && ANDROID_TTS_PROVIDER_TYPES.has(String(p.type)));
}

/** C3: same for ASR providers (ASRProviderSetting polymorphic decoding). */
export function filterAsrProvidersForAndroid(providers: unknown): unknown[] {
  if (!Array.isArray(providers)) return [];
  return providers.filter((p) => isRecord(p) && ANDROID_ASR_PROVIDER_TYPES.has(String(p.type)));
}

/** A-1: convert PC preset message ({role, content} shorthand) to Android UIMessage shape.
 *  Android UIMessage.parts is required (no default); role @SerialName is lowercase. Messages already
 *  in Android shape (with parts) only get role hygiene. Delete explicit null id/createdAt keys. */
export function toAndroidPresetMessage(pm: unknown): unknown {
  if (!isRecord(pm)) return pm;
  const fixed: any = { ...pm };
  fixed.role = typeof fixed.role === "string" && fixed.role ? fixed.role.toLowerCase() : "user";
  if (!Array.isArray(fixed.parts)) {
    const content = typeof fixed.content === "string" ? fixed.content : "";
    fixed.parts = content ? [{ type: "text", text: content }] : [];
  }
  fixed.parts = filterMessagePartsForAndroid(fixed.parts);
  delete fixed.content;
  if (fixed.id == null || (typeof fixed.id === "string" && !UUID_RE.test(fixed.id))) delete fixed.id;
  if (fixed.createdAt == null) delete fixed.createdAt;
  return fixed;
}

/** Generate a Room-compatible SQLite database from PC's conversation data so Android can
 *  restore chat history from a PC-origin backup zip.
 *  Topic 3 T-1/T-2 refactor:
 *  - With cached template (original DB from last Android import): rebuild on top of it — clear and
 *    repopulate PC-managed tables (conversations/nodes/memory), preserve Android-only tables
 *    (workspaces / conversation_folder / favorites / GenMedia, etc.), and backfill unknown
 *    ConversationEntity columns (e.g. folder_id) by conversation id.
 *  - Without template (first export for pure PC users): create fresh DB from vendored Android Room
 *    schema v24 instead of silently producing a zip with no conversations. */
/** Downgrade stats for Android conversation DB generation: counts parts downgraded to placeholder text
 *  by the C3 allowlist, surfaced via X-Export-Warnings so users know some content was downgraded. */
export interface AndroidDbBuildResult {
  ok: boolean;
  downgradedParts: number;
}

function generateRikkaHubDb(dbPath: string, backupNameById?: Map<number, string>): AndroidDbBuildResult {
  try {
    const cachedDbPath = join(dataDir, "rikka_hub_cached.db");
    const counter = { downgraded: 0 };
    if (existsSync(cachedDbPath)) {
      buildAndroidDbOnCachedBase(cachedDbPath, dbPath, backupNameById, counter);
    } else {
      buildAndroidDbFromVendoredSchema(dbPath, backupNameById, counter);
    }
    return { ok: true, downgradedParts: counter.downgraded };
  } catch (err) {
    reportError("backup", "error", "Failed to generate mobile conversation database; export will not include conversations", err, "android_db_export_failed");
    return { ok: false, downgradedParts: 0 };
  }
}

/** ConversationEntity columns written by PC (must stay in sync with insertConversationsIntoDb).
 *  Other columns are treated as Android-owned and backfilled by id during cached-base rebuilds. */
const PC_MANAGED_CONVERSATION_COLUMNS = new Set([
  "id", "assistant_id", "title", "nodes", "create_at", "update_at", "suggestions", "is_pinned", "custom_system_prompt",
  "mode_injection_ids", "lorebook_ids",
]);

/** T-2: rebuild on top of cached Android DB. Repopulates PC-managed tables while preserving
 *  Android-owned tables and unknown columns. Drops FTS5 virtual tables (and their shadow tables;
 *  Android Room rebuilds them in onOpen, and leftover shadow tables would crash FTS recreation).
 *  Operates on a working copy in the OS temp dir (outside stage) because bun:sqlite close() uses
 *  sqlite3_close_v2 semantics and can hold file handles on Windows until GC, breaking zip compression.
 *  After VACUUM + wal_checkpoint(TRUNCATE), copies the merged main DB file into stage.
 *  Cannot use in-memory Database.deserialize because cached DBs are WAL-mode (SQLITE_CANTOPEN in memory). */
function buildAndroidDbOnCachedBase(cachedDbPath: string, dbPath: string, backupNameById?: Map<number, string>, counter?: { downgraded: number }): void {
  const workPath = join(tempDir(), `rikkahub-android-db-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.db`);
  copyFileSync(cachedDbPath, workPath);
  const db = new Database(workPath);
  try {
    // 1. Snapshot Android-owned columns to backfill by id after repopulation.
    const convCols = (db.prepare("PRAGMA table_info(ConversationEntity)").all() as { name: string }[]).map((c) => c.name);
    const extraCols = convCols.filter((n) => !PC_MANAGED_CONVERSATION_COLUMNS.has(n));
    const extrasById = new Map<string, unknown[]>();
    if (extraCols.length > 0) {
      const colList = extraCols.map((c) => `"${c}"`).join(", ");
      for (const row of db.prepare(`SELECT id, ${colList} FROM ConversationEntity`).all() as Record<string, unknown>[]) {
        extrasById.set(String(row.id), extraCols.map((c) => row[c]));
      }
    }
    // 2. DROP FTS5 virtual tables (along with shadow tables).
    const ftsTables = (db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL").all() as { name: string; sql: string }[])
      .filter((t) => /\bUSING\s+fts5\b/i.test(t.sql));
    for (const t of ftsTables) db.exec(`DROP TABLE IF EXISTS "${t.name}"`);
    // 3. Clear and repopulate PC-managed tables.
    db.exec("DELETE FROM message_node");
    db.exec("DELETE FROM ConversationEntity");
    if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='MemoryEntity'").get()) {
      db.exec("DELETE FROM MemoryEntity");
    }
    insertConversationsIntoDb(db, backupNameById, counter);
    insertMemoriesIntoDb(db);
    // 4. Backfill Android-owned columns (no-op if conversation was deleted on PC).
    if (extraCols.length > 0 && extrasById.size > 0) {
      const setList = extraCols.map((c) => `"${c}" = ?`).join(", ");
      const update = db.prepare(`UPDATE ConversationEntity SET ${setList} WHERE id = ?`);
      for (const [convId, values] of extrasById) update.run(...(values as never[]), convId);
    }
    // 5. Reclaim space from old base data and checkpoint(TRUNCATE) WAL back into main DB
    //    so workPath is a complete, consistent DB image ready to copy.
    db.exec("VACUUM");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
  copyFileSync(workPath, dbPath);
  // Best-effort cleanup of working copy; ignore handle-lock errors since it lives in OS temp dir.
  for (const suffix of ["", "-wal", "-shm"]) {
    try { rmSync(workPath + suffix); } catch { /* best-effort */ }
  }
}

/** T-1: create fresh DB from vendored Android Room schema when no template exists. The schema file
 *  is a byte-for-byte copy of Android app/schemas/.../24.json; setupQueries creates room_master_table
 *  with identityHash, and android_metadata gets a conventional locale row. */
function buildAndroidDbFromVendoredSchema(dbPath: string, backupNameById?: Map<number, string>, counter?: { downgraded: number }): void {
  const schema = (androidSchemaV24 as {
    database: {
      version: number;
      entities: Array<{ tableName: string; createSql: string; indices?: Array<{ createSql: string }> }>;
      setupQueries?: string[];
    };
  }).database;
  const db = new Database(":memory:");
  try {
    db.exec(`PRAGMA user_version = ${Number(schema.version)}`);
    db.exec("CREATE TABLE android_metadata (locale TEXT)");
    db.prepare("INSERT INTO android_metadata VALUES (?)").run("en_US");
    for (const q of schema.setupQueries ?? []) db.exec(q);
    for (const entity of schema.entities) {
      db.exec(entity.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      for (const idx of entity.indices ?? []) {
        db.exec(idx.createSql.replaceAll("${TABLE_NAME}", entity.tableName));
      }
    }
    insertConversationsIntoDb(db, backupNameById, counter);
    insertMemoriesIntoDb(db);
    writeFileSync(dbPath, db.serialize());
  } finally {
    db.close();
  }
}

/** Write PC memories into rikka_hub.db's MemoryEntity table (PC->APP, §7.7). Clones schema from
 *  cached.db (skips if older APP DB lacks MemoryEntity). Omits id (SQLite AUTOINCREMENT) and
 *  timestamps (not in APP schema); assistantId matches under full-replace semantics. */
function insertMemoriesIntoDb(db: InstanceType<typeof Database>) {
  const hasTable = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='MemoryEntity'").get();
  if (!hasTable) return;
  const flat = memoryStore.exportFlat();
  if (flat.length === 0) return;
  const stmt = db.prepare("INSERT INTO MemoryEntity (assistant_id, content) VALUES (?, ?)");
  const seen = new Set<string>();
  for (const m of flat) {
    const content = String(m.content ?? "").trim();
    if (!content) continue;
    const assistantId = String(m.assistantId ?? GLOBAL_MEMORY_ID) || GLOBAL_MEMORY_ID;
    const key = `${assistantId} ${content}`;
    if (seen.has(key)) continue;
    seen.add(key);
    stmt.run(assistantId, content);
  }
}

// ----- 1.2.6 migration: state.json conversations -> live DB (one-time, P1) -----
//
// Trigger: state.json still has conversations array and appliedMigrations lacks
// "conversations-sqlite-1.2.6". Crash-safe flow:
//   1. Backup state.json -> state.json.pre-sqlite.bak (safety net, never overwrites)
//   2. Populate DB (single transaction, idempotent INSERT OR REPLACE)
//   3. Write slim state.json (remove conversations + add migration marker, atomic temp+rename)

// Android alignment batch 6: PC attachment refs use /api/files/<id>/content, which Android cannot
// resolve. Rewrite to Android's native upload absolute-path URI on export (reversible by
// rewriteAndroidFileUrl on PC import). Filename is JSON-escaped.
/** Android alignment batch 6 (Audit A P0): legacy {error}/{pending} payloads in ToolPart.output lack
 *  a type discriminator, crashing Android sealed polymorphic decoding. Wrap as text part to match
 *  Android GenerationHandler. Export-only; PC internal contract unchanged. */
export function wrapToolOutputEntriesForAndroid(output: unknown[]): unknown[] {
  return output.map((entry: any) =>
    entry && typeof entry === "object" && !Array.isArray(entry) && typeof entry.type !== "string"
      ? { type: "text", text: JSON.stringify(entry) }
      : entry,
  );
}

const ANDROID_UPLOAD_URI_PREFIX = "file:///data/user/0/me.rerere.rikkahub/files/upload/";
export function rewritePcUrlsToAndroidUpload(jsonText: string, backupNameById: Map<number, string>): string {
  return jsonText.replace(/\/api\/files\/(\d+)\/content/g, (whole, idStr: string) => {
    const name = backupNameById.get(Number(idStr));
    if (name === undefined) return whole;
    return `${ANDROID_UPLOAD_URI_PREFIX}${JSON.stringify(name).slice(1, -1)}`;
  });
}

function insertConversationsIntoDb(db: InstanceType<typeof Database>, backupNameById?: Map<number, string>, counter?: { downgraded: number }) {
  // Android alignment batch 6: write custom_system_prompt when present in template, checking PRAGMA
  // for nullability. Keep 8-column insert for older templates without it.
  const convCols = db.prepare("PRAGMA table_info(ConversationEntity)").all() as { name: string; notnull: number }[];
  const cspCol = convCols.find((c) => c.name === "custom_system_prompt");
  // Topic 9: per-conversation injection binding columns (mode_injection_ids/lorebook_ids, JSON arrays).
  // Same strategy as custom_system_prompt: write only if present in template.
  const hasInjectionCols = convCols.some((c) => c.name === "mode_injection_ids") && convCols.some((c) => c.name === "lorebook_ids");
  const extraCols = [
    ...(cspCol ? ["custom_system_prompt"] : []),
    ...(hasInjectionCols ? ["mode_injection_ids", "lorebook_ids"] : []),
  ];
  const allCols = ["id", "assistant_id", "title", "nodes", "create_at", "update_at", "suggestions", "is_pinned", ...extraCols];
  const insertConv = db.prepare(
    `INSERT OR REPLACE INTO ConversationEntity (${allCols.join(", ")}) VALUES (${allCols.map(() => "?").join(", ")})`,
  );
  const insertNode = db.prepare("INSERT OR REPLACE INTO message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, ?)");
  // DB-first batch 1: export reads from live DB (flushing dirty data first), one conversation at a time.
  flushConvDirtyNow();
  const liveDb = getConversationsDb();
  const exportMetas = liveDb ? listAllConversationMetas(liveDb) : [];
  const txn = db.transaction(() => {
    for (const conv of exportMetas) {
      try {
        const baseVals: (string | number | null)[] = [conv.id, conv.assistantId || DEFAULT_ASSISTANT_ID, conv.title || "", "[]", conv.createAt || Date.now(), conv.updateAt || Date.now(), JSON.stringify(conv.chatSuggestions || []), conv.isPinned ? 1 : 0];
        if (cspCol) baseVals.push(conv.systemPrompt ? conv.systemPrompt : (cspCol.notnull ? "" : null));
        if (hasInjectionCols) {
          baseVals.push(JSON.stringify(conv.modeInjectionIds ?? []), JSON.stringify(conv.lorebookIds ?? []));
        }
        insertConv.run(...baseVals);
        const convNodes = liveDb ? loadConversationNodesFromDb(liveDb, conv.id) : [];
        for (let i = 0; i < convNodes.length; i++) {
          const node = convNodes[i];
          if (!node?.id) continue;
          const toLocalDt = (v: any) => typeof v === "string" ? v.replace(/Z$/, "").replace(/[+-]\d{2}:\d{2}$/, "") : v;
          const toInstant = (v: any) => typeof v === "string" && v && !v.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(v) ? v + "Z" : v;
          const fixParts = (parts: any[]) => parts.map((p: any) => {
            if (!p || typeof p !== "object") return p;
            let fixed = { ...p };
            if (fixed.createdAt) fixed.createdAt = toInstant(fixed.createdAt);
            if (fixed.finishedAt) fixed.finishedAt = toInstant(fixed.finishedAt);
            if (fixed.type === "tool") {
              // M3-2 (§9.1B): convert pi shape -> Android native workspace_* shape for native diff/terminal cards.
              fixed = adaptWorkspaceToolPartForAndroid(fixed);
              // Android alignment batch 6 (Audit A P0): wrap discriminator-less tool payloads as text part.
              if (Array.isArray(fixed.output)) {
                fixed.output = wrapToolOutputEntriesForAndroid(fixed.output);
              }
            }
            return fixed;
          });
          const msgs = (node.messages || []).map((m: any) => {
            const out: Record<string, unknown> = {
              // E-1: Android UIMessage.id is a non-null Uuid (rejects explicit null/invalid format);
              // writing id: null previously bricked conversations on Android.
              id: typeof m.id === "string" && UUID_RE.test(m.id) ? m.id : crypto.randomUUID(),
              role: String(m.role || "user").toLowerCase(),
              // A-3: filter PC-only parts (loading) and malformed objects; see helper doc.
              parts: filterMessagePartsForAndroid(fixParts(m.parts || []), PC_ONLY_MESSAGE_PART_TYPES, counter),
              // A-2: filter PC-only annotations (model_call_error) and malformed objects; see helper doc.
              annotations: filterAnnotationsForAndroid(m.annotations),
              finishedAt: toLocalDt(m.finishedAt) ?? null,
              modelId: typeof m.modelId === "string" && UUID_RE.test(m.modelId) ? m.modelId : null,
              usage: m.usage || null,
              translation: m.translation || null,
            };
            // createdAt is non-null with a default: omit if null so Android uses its default (finishedAt is nullable).
            const createdAt = toLocalDt(m.createdAt);
            if (createdAt != null) out.createdAt = createdAt;
            return out;
          });
          const nodeJson = JSON.stringify(msgs);
          insertNode.run(node.id, conv.id, i, backupNameById ? rewritePcUrlsToAndroidUpload(nodeJson, backupNameById) : nodeJson, node.selectIndex ?? 0);
        }
      } catch (err) { console.warn(`[backup] skipping conversation ${conv.id}: ${err}`); }
    }
  });
  txn();
}

// Writes the backup zip directly to a caller-provided path and returns its size. Used
// by the local-export endpoint to avoid pulling the whole zip into a Buffer just to turn
// around and stream it as the HTTP response — for users with multi-GB attachments, the zip
// itself can exceed 4 GB and Buffer.from(...) on it is an OOM in waiting.
// Collect all file id references across the system: full state JSON (avatars/gallery URLs) +
// live DB node messages (attachments/tool output images) + generatedImages.fileId.
// Union scan: err on the side of keeping; only unreferenced orphans are excluded from backup.
// Caller must run flushConvDirtyNow() first.
// ── 5-2 Adaptive zip timeout ────────────────────────────────────
// Fixed 120s times out on multi-GB attachment libraries on HDDs. Scale by staging size:
// 120s base + 125ms per MB (conservative 8 MB/s), capped at 30 minutes.
export function adaptiveZipTimeoutMs(totalBytes: number): number {
  const BASE_MS = 120_000;
  const MS_PER_MB = 125;
  const CAP_MS = 30 * 60_000;
  return Math.min(BASE_MS + Math.round((totalBytes / (1024 * 1024)) * MS_PER_MB), CAP_MS);
}

function dirSizeBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) total += dirSizeBytes(p);
    else if (entry.isFile()) total += statSync(p).size;
  }
  return total;
}

// ── 5-3 Do not silently swallow attachment staging failures ─────
// Return failure count so caller reports via reportError instead of producing a silently incomplete backup.
export function stageUploadFilesInto(
  uploadStage: string,
  copies: Array<{ srcPath: string; name: string }>,
  onProgress?: (msg: string) => void,
): { staged: number; failed: number; firstError?: string } {
  let staged = 0;
  let failed = 0;
  let firstError: string | undefined;
  let done = 0;
  for (const { srcPath, name } of copies) {
    done++;
    onProgress?.(`Packaging attachments (${done}/${copies.length})...`);
    try {
      copyFileSync(srcPath, join(uploadStage, name)); // 5-7: same as above
      staged++;
    } catch (copyErr) {
      failed++;
      if (!firstError) firstError = `${name}: ${copyErr}`;
      console.warn("[backup] failed to stage upload file", srcPath, copyErr);
    }
  }
  return { staged, failed, firstError };
}

// R1-13: exported for reuse by data-dir hygiene orphan attachment stats.
export function collectReferencedFileIds(): Set<number> {
  const ids = new Set<number>();
  collectPcFileRefs(safeJsonStringify(state), ids);
  for (const img of state.generatedImages ?? []) {
    if (typeof img.fileId === "number") ids.add(img.fileId);
  }
  const db = getConversationsDb();
  if (db) {
    // B1: pre-filter message nodes with SQL LIKE (only load nodes containing /api/files/ into JS)
    // to avoid pulling the entire DB text into the JS heap.
    collectConversationReferencedFileIds(db, ids);
  }
  return ids;
}

type UploadStagingPlan = {
  copies: Array<{ srcPath: string; name: string }>;
  backupNameById: Map<number, string>;
  totalFiles: number;
  missingSkipped: number;
  orphanSkipped: number;
  dedupedCount: number;
};

// Batch 5: attachment staging plan. 1) Skip unreferenced orphans; 2) Content sha256 dedup (only on
// size-collision groups), sharing one zip filename across duplicate ids; 3) Collision avoidance via stem_<id>.ext.
// R4-6: cross-platform filename sanitization for staging (handles Windows-illegal chars, control chars,
// '#' URL anchor separator, trailing dots/spaces, Windows reserved device names, and >150-char names).
export function sanitizeStagingFileName(rawName: string): string {
  let name = rawName.replace(/[<>:"/\\|?*#\x00-\x1f]/g, "_").replace(/[. ]+$/, "");
  // Reserved device name check is sourced from foundation/windows-names; '_' prefixing is frozen.
  if (isWindowsReservedName(name)) name = `_${name}`;
  if (name.length > 150) {
    const ext = extname(name);
    name = name.slice(0, 150 - ext.length) + ext;
  }
  return name;
}

function buildUploadStagingPlan(): UploadStagingPlan {
  const referenced = collectReferencedFileIds();
  const resolved: Array<{ file: (typeof state.files)[number]; srcPath: string; size: number }> = [];
  let missingSkipped = 0;
  let orphanSkipped = 0;
  for (const file of state.files) {
    // path may be stale after cross-machine/platform migration or dataDir move.
    // PC files are named <id>.<ext>; fall back to locating by id under filesDir.
    let srcPath = file.path;
    if (!srcPath || !existsSync(srcPath)) {
      const ext = extname(file.fileName || "") || extname(file.path || "") || "";
      const fallback = join(filesDir, `${file.id}${ext}`);
      srcPath = existsSync(fallback) ? fallback : "";
    }
    if (!srcPath) {
      missingSkipped++;
      continue;
    }
    if (!referenced.has(file.id)) {
      orphanSkipped++;
      continue;
    }
    // 5-7: skip as missing if deleted between existsSync and statSync (TOCTOU).
    try {
      resolved.push({ file, srcPath, size: statSync(srcPath).size });
    } catch {
      missingSkipped++;
    }
  }
  const sizeCount = new Map<number, number>();
  for (const r of resolved) sizeCount.set(r.size, (sizeCount.get(r.size) ?? 0) + 1);
  const usedNames = new Set<string>();
  const nameByHash = new Map<string, string>();
  const backupNameById = new Map<number, string>();
  const copies: Array<{ srcPath: string; name: string }> = [];
  let dedupedCount = 0;
  for (const { file, srcPath, size } of resolved) {
    const hash = (sizeCount.get(size) ?? 0) > 1 ? hashFileSha256(srcPath) : null;
    if (hash) {
      const prior = nameByHash.get(hash);
      if (prior) {
        backupNameById.set(file.id, prior);
        dedupedCount++;
        continue;
      }
    }
    // R4-6: cross-platform sanitization; see sanitizeStagingFileName.
    const sanitized = sanitizeStagingFileName(file.fileName || "");
    let name = sanitized || `${file.id}${extname(srcPath) || ""}`;
    if (usedNames.has(name)) {
      const ext = extname(name);
      const stem = name.slice(0, name.length - ext.length);
      name = `${stem}_${file.id}${ext}`;
    }
    usedNames.add(name);
    if (hash) nameByHash.set(hash, name);
    backupNameById.set(file.id, name);
    copies.push({ srcPath, name });
  }
  return { copies, backupNameById, totalFiles: state.files.length, missingSkipped, orphanSkipped, dedupedCount };
}

/** B4-1: export return value. size = zip bytes; warnings = critical downgrades (Android DB or
 *  attachment staging failures), surfaced via X-Export-Warnings header for explicit UI toast. */
export interface BackupExportResult {
  size: number;
  warnings: string[];
}

export function createSettingsBackupZipToPath(targetZipPath: string, onProgress?: (message: string) => void): BackupExportResult {
  const warnings: string[] = [];
  const tmpRoot = join(tempDir(), `rikkahub-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const stageDir = join(tmpRoot, "stage");
  mkdirSync(stageDir, { recursive: true });
  try {
    // Batch 5: compute attachment staging plan first so backupName is included in pc-backup.json
    // and settings.json avatar/image URLs can be rewritten to Android upload URIs (Topic 3 H-1).
    onProgress?.("Analyzing attachment references...");
    flushConvDirtyNow();
    const uploadPlan = buildUploadStagingPlan();
    onProgress?.("Preparing configuration files...");
    console.log(`[backup] staging settings.json...`);
    // Strip mobile-incompatible modalities (AUDIO/VIDEO/DOCUMENT) on export (Issue #11) without
    // mutating runtime state.settings. Also rewrite /api/files/<id>/content URLs in settings.json
    // to Android upload URIs (Topic 3 H-1); pc-backup.json stays in PC format.
    const sanitizedSettings = sanitizeModelModalitiesForExport(state.settings);
    writeFileSync(
      join(stageDir, "settings.json"),
      rewritePcUrlsToAndroidUpload(
        safeJsonStringify(rewriteAvatarsInSettings(sanitizedSettings, PC_AVATAR_TYPE_TO_ANDROID)),
        uploadPlan.backupNameById,
      ),
    );
    console.log(`[backup] staging pc-backup.json...`);
    writeFileSync(
      join(stageDir, "pc-backup.json"),
      safeJsonStringify(backupPayloadMetadataOnly(sanitizedSettings, uploadPlan.backupNameById)),
    );
    // Backup 2.0: PC-native conversation dump — authoritative for PC->PC restore, decoupled from Android
    // template. Always written when live DB is open (even with 0 conversations); Android ignores unknown files.
    onProgress?.("Exporting conversation database...");
    try {
      flushConvDirtyNow();
      const dumped = exportPcConversationsDump(join(stageDir, "pc_conversations.db"));
      if (dumped >= 0) console.log(`[backup] pc_conversations.db staged (${dumped} conversations)`);
    } catch (dumpErr) {
      reportError("backup", "error", "Failed to export desktop conversation database; restore will fall back to mobile format", dumpErr, "pc_db_export_failed");
    }
    if ((getConversationsDb() ? listAllConversationMetas(getConversationsDb()!).length : 0) > 0 || memoryStore.exportFlat().length > 0) {
      onProgress?.("Generating mobile conversation database...");
      const dbPath = join(stageDir, "rikka_hub.db");
      try {
        const dbResult = generateRikkaHubDb(dbPath, uploadPlan.backupNameById);
        if (dbResult.ok) {
          if (dbResult.downgradedParts > 0) {
            // B2<->C3: surface downgraded parts so users are informed.
            warnings.push(`${dbResult.downgradedParts} content segment(s) are not yet supported in the mobile app and were downgraded to placeholder text`);
          }
          for (const suffix of ["-wal", "-shm", "-journal"]) {
            const p = dbPath + suffix;
            if (existsSync(p)) try { rmSync(p); } catch { /* */ }
          }
          writeFileSync(join(stageDir, "rikka_hub-wal"), Buffer.alloc(0));
          writeFileSync(join(stageDir, "rikka_hub-shm"), Buffer.alloc(0));
        } else {
          if (existsSync(dbPath)) try { rmSync(dbPath); } catch { /* */ }
          // B4-1: rikka_hub.db is the sole PC->APP conversation carrier; still emit zip (PC->PC uses
          // pc_conversations.db) but warn the user explicitly.
          warnings.push("Failed to generate conversation database (rikka_hub.db); restoring this backup on mobile will not include conversations");
        }
      } catch (dbErr) {
        console.error("[backup] generateRikkaHubDb failed:", dbErr);
        if (existsSync(dbPath)) try { rmSync(dbPath); } catch { /* */ }
        warnings.push("Failed to generate conversation database (rikka_hub.db); restoring this backup on mobile will not include conversations");
      }
    }
    if (uploadPlan.copies.length > 0) {
      const uploadStage = join(stageDir, "upload");
      mkdirSync(uploadStage, { recursive: true });
      const stageResult = stageUploadFilesInto(uploadStage, uploadPlan.copies, onProgress);
      if (stageResult.failed > 0) {
        reportError("backup", "error", `${stageResult.failed}/${uploadPlan.copies.length} attachment(s) failed to stage, backup is incomplete; first error: ${stageResult.firstError}`, undefined, "staging_failed", { failed: stageResult.failed, total: uploadPlan.copies.length, firstError: stageResult.firstError ?? "" });
        // B4-1: missing attachments are a critical downgrade; surface to UI.
        warnings.push(`${stageResult.failed}/${uploadPlan.copies.length} attachment(s) could not be included in the backup`);
      }
    }
    if (uploadPlan.missingSkipped > 0) {
      reportError("backup", "warn", `${uploadPlan.missingSkipped}/${uploadPlan.totalFiles} attachment source file(s) missing and omitted from backup`, undefined, "attachments_missing", { missing: uploadPlan.missingSkipped, total: uploadPlan.totalFiles });
    }
    if (uploadPlan.orphanSkipped > 0 || uploadPlan.dedupedCount > 0) {
      console.log(`[backup] upload staging: skipped ${uploadPlan.orphanSkipped} unreferenced orphan(s), deduped ${uploadPlan.dedupedCount} duplicate(s)`);
    }
    if (existsSync(skillsDir)) {
      onProgress?.("Packaging skill files...");
      const skillsStage = join(stageDir, "skills");
      mkdirSync(skillsStage, { recursive: true });
      copyDirRecursive(skillsDir, skillsStage);
    }
    // P7: engine session state (compaction records) lives in conversation rows inside the PC DB dump.
    // Android alignment batch 6: pass through fonts/ verbatim so APP->PC->APP round-trips preserve custom fonts.
    const fontsDir = join(dataDir, "fonts");
    if (existsSync(fontsDir)) {
      const fontsStage = join(stageDir, "fonts");
      mkdirSync(fontsStage, { recursive: true });
      copyDirRecursive(fontsDir, fontsStage);
    }
    // Global workspace instructions (pc-data/AGENTS.md, engine-neutral): carry over on PC->PC migration.
    // Only copy the 4 candidate filenames (AGENTS.MD/CLAUDE.MD case variants); hardcoded intentionally
    // as part of the frozen backup contract.
    const dataRootStage = stageDir;
    for (const name of ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"]) {
      const src = join(dataDir, name);
      try {
        if (statSync(src).isFile()) copyFileSync(src, join(dataRootStage, name));
      } catch { /* not found -> skip */ }
    }
    onProgress?.("Compressing...");
    if (existsSync(targetZipPath)) rmSync(targetZipPath);
    const zipTimeoutMs = adaptiveZipTimeoutMs(dirSizeBytes(stageDir));
    console.log(`[backup] creating zip from ${stageDir} → ${targetZipPath} (${readdirSync(stageDir).join(", ")})`);
    // Z-1: zip creation funnels through backup/zip.ts (normalizing Windows backslash entry names
    // in the central directory so Android's "upload/" prefix matching doesn't skip them).
    createZipFromDirectory(stageDir, targetZipPath, zipTimeoutMs);
    if (!existsSync(targetZipPath)) {
      throw new Error("Zip file was not created (file missing after archiver exited 0)");
    }
    return { size: statSync(targetZipPath).size, warnings };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}
