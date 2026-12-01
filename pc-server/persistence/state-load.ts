// persistence/state-load.ts — state.json loading, normalization, and one-time migrations (conversations to SQLite, memories to files).
// Rule: pure move from server.ts (phase 5.3h), behavior unchanged. Migration constant semantics are in json-store.ts.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { AssistantMemoryFile, Conversation, GlobalMemoryFile, JsonValue, Provider, State, StoredFile, WriteStrategy } from "../foundation/types";
import { getStringArray, id, isRecord, mergeById, uniqueStrings } from "../foundation/utils";
import { assistantMemoryPath, dataDir, filesDir, globalMemoryPath, pendingMemoryPath, skillsDir, statePath } from "../foundation/paths";
import { normalizeProxyConfig, normalizePreferredPort } from "../foundation/net";
import {
  CONVERSATIONS_SQLITE_MIGRATION,
  MEMORY_FILE_SPLIT_MIGRATION,
  maybeAdoptFresherRecovery,
  recoverStateFromBackups,
  sweepAgedRecoveryArchives,
  sweepStaleStateTempFiles,
  writeSlimStateJsonSync,
  writeSlimStateJsonSyncForMemory,
} from "./json-store";
import { reportError } from "../observability/app-errors";
import { getConversationsDb, migrateConversationsIntoDbBatched, openConversationsDb, resetConversationsDbTo } from "../conversations";
import { setStartupPhase } from "../foundation/startup-gate";
import { countConversations } from "../conversations/read-queries";
import { GLOBAL_MEMORY_ID, memoryStore } from "../memory";
import { DEFAULT_AUTO_MODEL_ID, NA_API_PRESET_MODELS, NA_API_PROVIDER_ID, OAUTH_PROVIDER_IDS, SUNSET_PROVIDER_IDS, TENCENT_PROVIDER_ID, builtinProviderRank, enrichModel, inferModelAbilities, model, placeOAuthProvidersAfterAnchors } from "../model-providers";
import { isPresetOAuthProviderId } from "../model-providers/auth/flows";
import { normalizeTtsProviders } from "../media/tts";
import { normalizeAsrProviders } from "../media/asr";
import { normalizeS3Config, normalizeWebDavConfig } from "../app-config/backup-config";
import { hashFileSha256, rewriteAndroidFileUrlsDeep, rewritePcFileUrlsDeep } from "../backup/file-refs";
import { writeExtractedTextSidecar } from "../files/index";
import { rebuildFtsFromNodeTable } from "../conversations/fts";
import { normalizeRequestStats } from "../api/logs";
import { DEFAULT_ASSISTANT_SYSTEM_PROMPT, SUNSET_TTS_PROVIDER_IDS, defaultSettings, defaultState } from "../app-config/defaults";
import {
  DEFAULT_COMPRESS_PROMPT,
  DEFAULT_OCR_PROMPT,
  DEFAULT_PROMPT_OPTIMIZE_PROMPT,
  DEFAULT_SUGGESTION_PROMPT,
  SUGGESTION_CHARACTER_LIMIT,
  DEFAULT_TITLE_PROMPT,
  DEFAULT_TRANSLATION_PROMPT,
  TITLE_CHARACTER_LIMIT,
} from "../app-config/prompts";

// 1.1.1 built-in provider reorder migration flag. Module-level export: pre-populated by backup/import.ts on restore
// (the provider order in a backup is already user-arranged; reordering after restore would break it, see R4-1).
export const PROVIDER_REORDER_MIGRATION = "provider-reorder-1.1.1";

// 2.0.0-preview-v4 second reorder (2026-09-26: NaAPI before DeepSeek, Zhipu/Moonshot
// following, MiniMax/MIMO next to Tencent Hunyuan; SiliconFlow partial sunset reverted 2026-10-22). Also registered in import.ts restore guarantee list.
export const PROVIDER_REORDER_MIGRATION_V2 = "provider-reorder-2.0.0-preview-v4";

// 2026-09-26 preset provider rename (shorter display names). Only replace when existing name matches old default verbatim
// (D7/R1-11 rule: leave untouched if the user edited even one character). No migration flag needed — idempotent (no longer matches after rename),
// and old names restored from backup also self-heal on next startup.
const PRESET_PROVIDER_RENAMES: ReadonlyArray<{ id: string; from: string; to: string }> = [
  { id: "3bc40dc1-b11a-46fa-863b-6306971223be", from: "智谱AI开放平台", to: "智谱" },
  { id: "386e0f29-8228-4512-affe-8fd8add82d88", from: "Vercel AI Gateway", to: "Vercel" },
  { id: OAUTH_PROVIDER_IDS["github-copilot"], from: "GitHub Copilot", to: "Copilot" },
];

export function normalizeState(input: Partial<State>): State {
  const fresh = defaultState();
  const parsedSettings = input.settings ?? fresh.settings;
  const normalized: State = {
    ...fresh,
    ...input,
    settings: {
      ...fresh.settings,
      ...parsedSettings,
    },
    conversations: Array.isArray(input.conversations)
      ? input.conversations.map((conversation) => ({
          ...conversation,
          systemPrompt: typeof conversation.systemPrompt === "string" ? conversation.systemPrompt : null,
        }))
      : [],
    files: Array.isArray(input.files) ? input.files : [],
    generatedImages: Array.isArray(input.generatedImages) ? input.generatedImages : [],
    logs: [],  // In-memory only: cleared on startup to match mobile (excluded from performStateSave)
    stats: normalizeRequestStats(input.stats, Array.isArray(input.logs) ? input.logs : []),
    memories: Array.isArray(input.memories) ? input.memories.filter(isRecord).map((memory, index) => {
      const now = Date.now();
      // Pre-2026-05 PC builds saved global-scope memories under "global" (without underscores).
      // Migrate any legacy records so they continue to surface for assistants with
      // `useGlobalMemory: true`, matching the Android schema literal.
      const rawAssistantId = String(memory.assistantId ?? (memory as any).assistant_id ?? GLOBAL_MEMORY_ID);
      const assistantId = rawAssistantId === "global" ? GLOBAL_MEMORY_ID : rawAssistantId;
      return {
        id: Number(memory.id ?? index + 1),
        assistantId,
        content: String(memory.content ?? ""),
        createdAt: Number(memory.createdAt ?? (memory as any).created_at ?? now),
        updatedAt: Number(memory.updatedAt ?? (memory as any).updated_at ?? now),
      };
    }).filter((memory) => memory.content.trim()) : [],
    nextFileId: typeof input.nextFileId === "number" ? input.nextFileId : 1,
    nextMemoryId: typeof input.nextMemoryId === "number" ? input.nextMemoryId : 1,
    nextGeneratedImageId: typeof input.nextGeneratedImageId === "number" ? input.nextGeneratedImageId : 1,
    launchCount: typeof input.launchCount === "number" ? input.launchCount : 0,
  };
  const defaults = defaultSettings();
  // Preset deletion tombstones (same pattern as R1-12 search services): mergeById unconditionally re-adds missing preset providers/assistants,
  // causing deleted presets to resurrect on restart. Tombstones live in settings, are written by delete endpoints, cleared on save/re-add,
  // and round-trip naturally with backups (included in pc-backup, ignored as unknown keys by Android zip). Only blocks default backfill —
  // entries explicitly present in the list are always kept (restored backups win). Missing field in old data -> empty tombstone, behavior unchanged.
  normalized.settings.dismissedProviderIds = uniqueStrings(getStringArray(normalized.settings.dismissedProviderIds));
  normalized.settings.dismissedAssistantIds = uniqueStrings(getStringArray(normalized.settings.dismissedAssistantIds));
  const dismissedProviderIds = new Set(normalized.settings.dismissedProviderIds);
  const dismissedAssistantIds = new Set(normalized.settings.dismissedAssistantIds);
  normalized.settings.providers = mergeById(
    normalized.settings.providers ?? [],
    defaults.providers.filter((item) => !dismissedProviderIds.has(item.id)),
  );
  // Place subscription providers adjacent to their API counterpart (§6.1): newly backfilled OAuth presets are appended to the end by mergeById,
  // so move them right after their same-vendor API anchor. Idempotent — only moves when not already adjacent, preserving manual user ordering.
  normalized.settings.providers = placeOAuthProvidersAfterAnchors(normalized.settings.providers);
  normalized.settings.providers = normalized.settings.providers.map((providerItem) => ({
    ...providerItem,
    promptCaching: providerItem.type === "claude" ? providerItem.promptCaching === true : providerItem.promptCaching,
    promptCacheTtl: providerItem.promptCacheTtl === "1h" ? "1h" : "5m",
    models: (providerItem.models ?? []).map((item) => enrichModel(item)),
  }));
  normalized.settings.assistants = mergeById(
    normalized.settings.assistants ?? [],
    defaults.assistants.filter((item) => !dismissedAssistantIds.has(item.id)),
  );
  // D7 (review): the default prompt changed second-granularity "Time: {{cur_datetime}}" to day-granularity "Date: {{cur_date}}"
  // (a63d46b; per-second timestamps busted system prompt prefix caching on every message), but existing users'
  // assistants still carry the old string. Same pattern as R1-11: one-time replacement only when verbatim-equal to old default;
  // untouched if the user edited anything. No migration flag; idempotent and round-trips with backups.
  const legacyDefaultPrompt = DEFAULT_ASSISTANT_SYSTEM_PROMPT.replace("- Date: {{cur_date}}", "- Time: {{cur_datetime}}");
  normalized.settings.assistants = normalized.settings.assistants.map((assistant) =>
    assistant.systemPrompt === legacyDefaultPrompt
      ? { ...assistant, systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT }
      : assistant,
  );
  // Backfill mcpToolOverrides for assistants saved before this field existed. Default empty
  // object = inherit all globally-enabled tools, no per-assistant overrides applied.
  normalized.settings.assistants = normalized.settings.assistants.map((assistant) => {
    // Topic 3 F-1: Android renamed contextMessageSize to contextMessageLimit (same semantics: max
    // context messages, 0 = unlimited); PC aligns to match the backup contract. Legacy keys from old state/backups
    // are migrated once and stripped (explicit destructuring so stale keys don't leak to Android exports).
    // Idempotent: if the new key already exists, the old key is simply dropped without overwriting.
    const { contextMessageSize: legacyLimit, ...rest } = assistant as typeof assistant & { contextMessageSize?: unknown };
    return {
      ...rest,
      contextMessageLimit: typeof rest.contextMessageLimit === "number"
        ? rest.contextMessageLimit
        : (typeof legacyLimit === "number" ? legacyLimit : 0),
      mcpToolOverrides: isRecord(assistant.mcpToolOverrides)
        ? assistant.mcpToolOverrides as Record<string, Record<string, { enable?: boolean; needsApproval?: boolean }>>
        : {},
    };
  });
  // Normalize memorySettings + M1 migration inference: on first upgrade (no memorySettings in settings),
  // default globalEnabled to false if all assistants have enableMemory=false (avoiding unexpected global injection),
  // otherwise default to true. Preserve existing user memorySettings and only validate writeStrategy.
  {
    const userMs = (parsedSettings as unknown as Record<string, unknown>).memorySettings;
    if (isRecord(userMs)) {
      const ws = String((userMs as unknown as Record<string, unknown>).writeStrategy ?? "ask");
      normalized.settings.memorySettings = {
        globalEnabled: (userMs as unknown as Record<string, unknown>).globalEnabled !== false,
        writeStrategy: ws === "always_assistant" || ws === "always_global" || ws === "readonly"
          ? (ws as WriteStrategy)
          : "ask",
      };
    } else {
      const allDisabled = normalized.settings.assistants.length > 0
        && normalized.settings.assistants.every((a) => !a.enableMemory);
      normalized.settings.memorySettings = { globalEnabled: !allDisabled, writeStrategy: "ask" };
    }
  }
  normalized.settings.displaySetting = { ...defaults.displaySetting, ...(normalized.settings.displaySetting ?? {}) };
  // Backfill keybindings: start from defaults and overlay user-saved entries per action. Ensures newly added actions get
  // defaults, unknown actions are filtered out, and every entry has complete fields even if state.json was hand-edited.
  const keybindingDefaults = defaults.keybindings as Record<string, JsonValue>;
  const userKeybindings = (normalized.settings.keybindings ?? {}) as Record<string, JsonValue>;
  const mergedKeybindings: Record<string, JsonValue> = {};
  for (const action of Object.keys(keybindingDefaults)) {
    const def = isRecord(keybindingDefaults[action]) ? keybindingDefaults[action] : {};
    const user = isRecord(userKeybindings[action]) ? userKeybindings[action] : {};
    mergedKeybindings[action] = { ...def, ...user };
  }
  normalized.settings.keybindings = mergedKeybindings;
  if (!String(normalized.settings.displaySetting.uiFontFamily ?? "").trim()) {
    normalized.settings.displaySetting.uiFontFamily = defaults.displaySetting.uiFontFamily;
    normalized.settings.displaySetting.uiFontFamilyCss = defaults.displaySetting.uiFontFamilyCss;
  }
  normalized.settings.titlePrompt = normalized.settings.titlePrompt || DEFAULT_TITLE_PROMPT;
  normalized.settings.translatePrompt = normalized.settings.translatePrompt || DEFAULT_TRANSLATION_PROMPT;
  normalized.settings.suggestionPrompt = normalized.settings.suggestionPrompt || DEFAULT_SUGGESTION_PROMPT;
  normalized.settings.ocrPrompt = normalized.settings.ocrPrompt || DEFAULT_OCR_PROMPT;
  normalized.settings.compressPrompt = normalized.settings.compressPrompt || DEFAULT_COMPRESS_PROMPT;
  normalized.settings.promptOptimizePrompt = normalized.settings.promptOptimizePrompt || DEFAULT_PROMPT_OPTIMIZE_PROMPT;
  // Fast model consolidation (aligns with APP 2.4.16): title/suggestion now share a unified fastModelId. If old state only has
  // separate titleModelId / suggestionModelId, migrate user customization to fastModelId (title first, then suggestion, else AUTO)
  // and delete legacy keys — single source of truth to prevent drift. Idempotent: legacy keys are cleared after backfill.
  {
    const legacy = normalized.settings as unknown as Record<string, unknown>;
    if (typeof legacy.fastModelId !== "string" || !legacy.fastModelId) {
      const legacyTitle = typeof legacy.titleModelId === "string" ? legacy.titleModelId : "";
      const legacySuggestion = typeof legacy.suggestionModelId === "string" ? legacy.suggestionModelId : "";
      normalized.settings.fastModelId = legacyTitle || legacySuggestion || DEFAULT_AUTO_MODEL_ID;
    }
    delete legacy.titleModelId;
    delete legacy.suggestionModelId;
  }
  // R1-11: title/suggestion default prompt length limits were raised from 10 to 15/18. The old approach unconditionally regex-replaced
  // "not exceed 10 characters" on every startup — silently overwriting custom prompts that intentionally said 10.
  // Instead of a migration flag (which pc-backup.json doesn't export, see R1-12), use stateless exact matching:
  // reconstruct the old default text (with limit 10) from the current default, and upgrade only on exact full-string match;
  // any customization (including intentional 10) is preserved verbatim. Idempotent and round-trips with backups.
  const legacyTitlePrompt = DEFAULT_TITLE_PROMPT.replace(`not exceed ${TITLE_CHARACTER_LIMIT} characters`, "not exceed 10 characters");
  if (normalized.settings.titlePrompt === legacyTitlePrompt) normalized.settings.titlePrompt = DEFAULT_TITLE_PROMPT;
  const legacySuggestionPrompt = DEFAULT_SUGGESTION_PROMPT.replace(`not exceed ${SUGGESTION_CHARACTER_LIMIT} characters`, "not exceed 10 characters");
  if (normalized.settings.suggestionPrompt === legacySuggestionPrompt) normalized.settings.suggestionPrompt = DEFAULT_SUGGESTION_PROMPT;
  // Backfill REASONING ability for previously-saved models (e.g. claude-opus-4-6) whose
  // abilities array was set before the inference regex covered them. Only adds — never removes.
  normalized.settings.providers = normalized.settings.providers.map((providerItem) => ({
    ...providerItem,
    models: (providerItem.models ?? []).map((modelItem) => {
      const inferred = inferModelAbilities(modelItem.modelId);
      const current = Array.isArray(modelItem.abilities) ? modelItem.abilities : [];
      const merged = uniqueStrings([...current, ...inferred]);
      return merged.length === current.length ? modelItem : { ...modelItem, abilities: merged };
    }),
  }));
  // Sunset cleanup (see SUNSET_PROVIDER_IDS): only remove legacy entries that have never had an apiKey configured.
  normalized.settings.providers = normalized.settings.providers.filter(
    (providerItem) => !SUNSET_PROVIDER_IDS.has(providerItem.id) || String(providerItem.apiKey ?? "").trim() !== "",
  );
  // Subscription provider shape repair (unconditional self-heal on every load, also fixes old values from backup restore):
  // 1) oauthStatus is a derived view sent to the frontend by stripAuthSecrets, not a stored field. Legacy settings/provider
  //    POST persisted the frontend's echoed view into state (leaving stale signedIn:true after sign-out).
  // 2) Preset subscription providers are OAuth-only with authMode always "oauth". Legacy sign-out / stale draft writes
  //    overwrote it to apiKey, breaking subscription card detection and startLogin.
  normalized.settings.providers = normalized.settings.providers.map((providerItem) => {
    const { oauthStatus: _view, ...rest } = providerItem as Provider & { oauthStatus?: unknown };
    const authMode = isPresetOAuthProviderId(rest.id) ? ("oauth" as const) : rest.authMode;
    if (!("oauthStatus" in providerItem) && authMode === rest.authMode) return providerItem;
    return authMode === undefined ? rest : { ...rest, authMode };
  });
  // 1.1.1 provider migrations:
  // (a) Rename Tencent Hunyuan to "腾讯混元" (mergeById preserves old name; force rename by id, keeping config).
  // (b) Backfill preset models for NaAPI when models is empty; do not overwrite customized models.
  normalized.settings.providers = normalized.settings.providers.map((providerItem) => {
    if (providerItem.id === TENCENT_PROVIDER_ID) {
      return { ...providerItem, name: "腾讯混元" };
    }
    if (providerItem.id === NA_API_PROVIDER_ID && (providerItem.models ?? []).length === 0) {
      return { ...providerItem, models: NA_API_PRESET_MODELS.map((mid) => model(mid)) };
    }
    return providerItem;
  });
  // 2026-09-26 renames (see PRESET_PROVIDER_RENAMES comment): conditional, idempotent, self-heals on restore.
  normalized.settings.providers = normalized.settings.providers.map((providerItem) => {
    const rename = PRESET_PROVIDER_RENAMES.find((entry) => entry.id === providerItem.id);
    return rename && providerItem.name === rename.from ? { ...providerItem, name: rename.to } : providerItem;
  });
  // 1.1.1: reorder built-in providers to preset order (applies to existing users too). User-added custom providers are not in
  // BUILTIN_PROVIDER_ORDER (rank = MAX_SAFE_INTEGER), so stable sort keeps them in their relative order after built-ins.
  // One-time migration recorded in appliedMigrations so subsequent manual user sorting is preserved.
  const appliedMigrations = Array.isArray(normalized.appliedMigrations) ? normalized.appliedMigrations : [];
  if (!appliedMigrations.includes(PROVIDER_REORDER_MIGRATION)) {
    normalized.settings.providers = [...normalized.settings.providers].sort(
      (a, b) => builtinProviderRank(a) - builtinProviderRank(b),
    );
    normalized.appliedMigrations = [...appliedMigrations, PROVIDER_REORDER_MIGRATION];
  }
  // 2.0.0-preview-v4 second reorder (see constant comment): runs once even if 1.1.1 flag is present. Sorting sinks
  // subscription rows not in BUILTIN_PROVIDER_ORDER to the end, so re-run anchor placement afterward
  // (including Copilot -> Vercel). One-time via flag so subsequent manual ordering is preserved.
  // Read appliedMigrations fresh here: the previous block may have appended to it.
  const migrationsBeforeV2Reorder = Array.isArray(normalized.appliedMigrations) ? normalized.appliedMigrations : [];
  if (!migrationsBeforeV2Reorder.includes(PROVIDER_REORDER_MIGRATION_V2)) {
    normalized.settings.providers = placeOAuthProvidersAfterAnchors(
      [...normalized.settings.providers].sort((a, b) => builtinProviderRank(a) - builtinProviderRank(b)),
    );
    normalized.appliedMigrations = [...migrationsBeforeV2Reorder, PROVIDER_REORDER_MIGRATION_V2];
  }
  // Topic 3 H-1 self-heal: legacy Android zip imports only rewrote file:///.../upload/<name> refs in messages,
  // missing settings (assistant/user avatars, etc.), leaving unresolvable Android paths on PC (broken avatars).
  // The file ledger preserves the original Android fileName, allowing exact relinking to /api/files/<id>/content.
  // Only touches file:// strings (fileSchemeOnly), so naturally idempotent; new imports rewrite in-place in backup/import.ts.
  if (JSON.stringify(normalized.settings).includes("file://")) {
    const uploadNameToId = new Map<string, number>();
    for (const f of normalized.files) {
      if (f && typeof f.fileName === "string" && f.fileName && typeof f.id === "number" && !uploadNameToId.has(f.fileName)) {
        uploadNameToId.set(f.fileName, f.id);
      }
    }
    if (uploadNameToId.size > 0) {
      normalized.settings = rewriteAndroidFileUrlsDeep(
        normalized.settings as unknown as JsonValue,
        uploadNameToId,
        { fileSchemeOnly: true },
      ) as unknown as State["settings"];
    }
  }
  // Audit R1-12: built-in search service backfilling must respect deletion tombstones. Previously, adding any missing
  // type on every startup resurrected deleted built-ins; one-time migration flags weren't enough because pc-backup.json
  // doesn't export appliedMigrations. Tombstones (dismissedSearchServiceTypes) live in settings, are written on delete,
  // cleared on manual re-add, and round-trip with backups. Missing field in old data -> empty tombstone.
  normalized.settings.dismissedSearchServiceTypes = uniqueStrings(
    getStringArray(normalized.settings.dismissedSearchServiceTypes).map((t) => t.toLowerCase()),
  );
  const dismissedSearchTypes = new Set(normalized.settings.dismissedSearchServiceTypes);
  const searchTypeOf = (service: JsonValue) => String((service as Record<string, JsonValue>).type ?? "").toLowerCase();
  const selectedSearchService = normalized.settings.searchServices?.[normalized.settings.searchServiceSelected];
  const selectedSearchId = isRecord(selectedSearchService) ? selectedSearchService.id : undefined;
  const removedSearchTypes = new Set(["zhipu", "doubao", "metaso", "bocha"]);
  const supportedSearchServices = normalized.settings.searchServices?.filter((service) => !removedSearchTypes.has(searchTypeOf(service)));
  normalized.settings.searchServices = supportedSearchServices?.length
    ? supportedSearchServices
    : defaults.searchServices.filter((service) => !dismissedSearchTypes.has(searchTypeOf(service)));
  const retainedSearchServiceIndex = normalized.settings.searchServices.findIndex(
    (service) => isRecord(service) && service.id === selectedSearchId,
  );
  normalized.settings.searchServiceSelected = Math.max(0, retainedSearchServiceIndex);
  normalized.settings.webDavConfig = normalizeWebDavConfig(normalized.settings.webDavConfig);
  normalized.settings.s3Config = normalizeS3Config(normalized.settings.s3Config);
  normalized.settings.proxyConfig = normalizeProxyConfig(normalized.settings.proxyConfig);
  normalized.settings.preferredPort = normalizePreferredPort(normalized.settings.preferredPort);
  // Backfill built-in search services (with tombstone exemption): add if type is absent and not dismissed.
  // Register new built-in services here; tombstones prevent resurrection without migration flags.
  const backfillSearchPresets: Array<Record<string, JsonValue>> = [
    { type: "serper", id: id(), name: "Serper", apiKey: "" },
    { type: "tinyfish", id: id(), name: "Tinyfish", apiKey: "" },
    { type: "firecrawl", id: id(), name: "Firecrawl", apiKey: "" },
    { type: "grok", id: id(), name: "Grok", apiKey: "", customUrl: "https://api.x.ai/v1/responses", model: "grok-4-fast" },
  ];
  for (const preset of backfillSearchPresets) {
    const presetType = String(preset.type);
    if (dismissedSearchTypes.has(presetType)) continue;
    if (normalized.settings.searchServices.some((service) => searchTypeOf(service) === presetType)) continue;
    normalized.settings.searchServices = [...normalized.settings.searchServices, preset];
  }
  normalized.settings.asrProviders = normalizeAsrProviders(normalized.settings.asrProviders);
  normalized.settings.selectedASRProviderId = normalized.settings.asrProviders.some((provider) => provider.id === normalized.settings.selectedASRProviderId)
    ? normalized.settings.selectedASRProviderId
    : normalized.settings.asrProviders[0]?.id ?? null;
  normalized.settings.ttsProviders = normalizeTtsProviders(normalized.settings.ttsProviders);
  normalized.settings.ttsProviders = normalized.settings.ttsProviders.filter(
    (providerItem) => !SUNSET_TTS_PROVIDER_IDS.has(providerItem.id) || String(providerItem.apiKey ?? "").trim() !== "",
  );
  normalized.settings.selectedTTSProviderId = normalized.settings.ttsProviders.some((provider) => provider.id === normalized.settings.selectedTTSProviderId)
    ? normalized.settings.selectedTTSProviderId
    : normalized.settings.ttsProviders[0]?.id ?? null;
  normalized.nextFileId = Math.max(
    normalized.nextFileId,
    ...normalized.files.map((file) => file.id + 1),
    1,
  );
  normalized.nextMemoryId = Math.max(
    normalized.nextMemoryId ?? 1,
    ...(normalized.memories ?? []).map((memory) => memory.id + 1),
    1,
  );
  normalized.nextGeneratedImageId = Math.max(
    normalized.nextGeneratedImageId,
    ...normalized.generatedImages.map((image) => Number(image.id) + 1).filter((value) => Number.isFinite(value)),
    1,
  );
  // R3-3: ssePostEndpoint was previously persisted into settings by mistake (stopped in api/handlers/settings.ts).
  // It is a runtime session cache (often carrying a sessionId) that becomes invalid after restart.
  // Unconditionally strip on every load — idempotent, no migration flag needed, and cleans up restored backups.
  if (Array.isArray(normalized.settings.mcpServers)) {
    normalized.settings.mcpServers = normalized.settings.mcpServers.map((server) => {
      if (!server || typeof server !== "object" || Array.isArray(server)) return server;
      if (!("ssePostEndpoint" in server)) return server;
      const clone = { ...(server as Record<string, JsonValue>) };
      delete clone.ssePostEndpoint;
      return clone as JsonValue;
    });
  }
  return normalized;
}

// ============================================================================
// Memory storage layer (introduced in 1.3.2)
//
// Memories are split out of state.json into pc-data/memory/ across three JSON files:
//   global_memory.json     global memories + nextMemoryId global counter
//   assistant_memory.json  all assistant memories (grouped by assistantId, with assistant name snapshot)
//   pending_memory.json    pending confirmation queue (enabled in phase 3, reserved in phase 1)
//
// Single entry point for all memory reads/writes, hiding file details. Design:
//   - Full in-memory cache, dual write (memory + atomic flush); reads use in-memory index with zero IO
//   - Atomic temp-rename writes (reusing state.json's 8-retry pattern), never overwriting in place
//   - Serialized write queue: only one write at a time, preventing AI writes from interleaving with bulk edits/imports
//   - S1 invariant: nextMemoryId is recomputed on startup = max(persisted memory id) + 1.
//     addMemory increments the counter before writing; persistAll writes global before assistant,
//     so a crash at any point self-heals on recompute and persisted IDs are never reused.
// ============================================================================

export async function loadState(): Promise<State> {
  mkdirSync(filesDir, { recursive: true });
  mkdirSync(skillsDir, { recursive: true });
  // 1.2.6: conversations migrated from state.json into live SQLite DB (rikka_hub.db). Slimmed state.json only keeps
  // non-conversation state (settings/files/images/memories/stats); conversations are read from the live DB.
  openConversationsDb();

  // Read state.json (legacy with conversations / slimmed / absent)
  let parsed: Partial<State> | null = null;
  if (!existsSync(statePath)) {
    parsed = defaultState();
  } else {
    // Three failure categories (aligned with APP 70b382f5, applied to PC startup semantics):
    //   1) Not found -> fresh install, default state.
    //   2) Transient IO error (EBUSY/EPERM from Windows antivirus/backup locks) ->
    //      exponential backoff retry; if still failing after 3 retries, rethrow so bootstrap marks startup failed
    //      and /api stays 503. Never fall back to backup on IO errors (that would downgrade a healthy file to a stale
    //      daily.bak and silently wipe a day's config changes on next save).
    //   3) Corrupt JSON (SyntaxError) -> quarantine original, then follow recovery chain (recovery -> daily.bak ->
    //      pre-sqlite.bak), falling back to default only if all fail.
    let text = "";
    try {
      text = readStateFileWithRetry(statePath);
      parsed = JSON.parse(text) as unknown as Partial<State>;
      // R1-2: state.json is intact but a newer recovery file exists on disk — written after 8 consecutive save failures
      // before last exit; ignoring it would silently drop all changes from the last session.
      const fresher = maybeAdoptFresherRecovery(dataDir, statePath);
      if (fresher) {
        reportError("persistence", "warn", `Detected newer recovery data from a previous failed save; adopted automatically: ${fresher.source}`, undefined, "recovery_adopted", { source: fresher.source, time: new Date(fresher.mtimeMs).toISOString() });
        parsed = fresher.state;
      }
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      // Quarantine corrupt original: keep a corrupt-<timestamp> copy in the data dir for inspection/manual salvage
      // (data dir hygiene keeps the latest per family and prunes >30d old copies), then run recovery chain.
      try {
        copyFileSync(statePath, `${statePath}.corrupt-${Date.now()}`);
      } catch (quarantineErr) {
        reportError("persistence", "warn", "Failed to quarantine corrupt settings file; continuing recovery without a backup copy", quarantineErr, "state_corrupt_quarantine_failed");
      }
      console.error("[loadState] Failed to parse state.json, falling back to recovery chain", err);
      const recovered = recoverStateFromBackups(dataDir, statePath);
      if (recovered) {
        reportError("persistence", "warn", `Settings file was corrupt and restored from backup ${recovered.source}; please verify your settings`, err, "state_restored_from_backup", { source: recovered.source, time: new Date(recovered.mtimeMs).toISOString() });
        parsed = recovered.state;
      } else {
        reportError("persistence", "error", "Settings file was corrupt with no usable backup; reset to defaults", err, "state_reset_default");
        parsed = defaultState();
      }
    }
  }
  // When recovery fails completely, parsed is already defaultState; null is unreachable (ENOENT throws above), kept for type narrowing.
  if (!parsed) parsed = defaultState();

  // Migrate + slim (first upgrade). Returns true if migrated (live DB is authoritative), false on failure.
  const migrated = await migrateConversationsIfNeeded(parsed);

  // DB-first: runtime source of truth = live DB + working set; do not preload conversations on startup.
  // Health probe: if migration completed but reading the live DB fails (e.g., page corruption),
  // try to refill the live DB from pre-sqlite.bak.
  if (migrated) probeConversationsDbOrRecover();

  const state = normalizeState(parsed);
  if (migrated) {
    // Migrated: state does not hold conversations (see State.conversations comment)
    delete state.conversations;
  }
  // Migration failed: keep parsed.conversations as retry source — performStateSave writes it back to state.json
  // so the next startup retries migration. Runtime reads are DB-backed so the list appears empty this run, but data is safe.
  migrateMemoryFilesIfNeeded(state);
  repairRelocatedFilePaths(state);
  migrateExtractedTextToSidecars(state);
  await migrateFileDedupIfNeeded(state);
  sweepStaleStateTempFiles(); // 1-4: safe to sweep before this process starts any atomic writes
  sweepAgedRecoveryArchives(); // R1-2: prune .applied recovery archives older than 30 days
  return state;
}

/** Exponential backoff reread for transient IO errors (100ms -> 200ms -> 400ms). SyntaxError from JSON.parse
 *  means the file was read but corrupt, so rethrow immediately for the recovery chain.
 *  readFn is only for regression tests to inject failure sequences; production always uses node:fs. */
export function readStateFileWithRetry(statePathValue: string, readFn: (path: string) => string = (p) => readFileSync(p, "utf8")): string {
  try {
    return readFn(statePathValue);
  } catch (err) {
    if (!(err instanceof Error)) throw err;
    const transient = /EBUSY|EPERM|EACCES|EAGAIN|UNKNOWN/i.test(err.message);
    if (!transient) throw err;
    console.warn(`[loadState] Failed to read state.json (likely temporary lock), retrying: ${err.message}`);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const syncSleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      syncSleep(100 * 2 ** (attempt - 1));
      try {
        return readFn(statePathValue);
      } catch (retryErr) {
        if (attempt === 3) throw retryErr;
        console.warn(`[loadState] state.json retry ${attempt}/3 failed, backing off`);
      }
    }
    throw err; // unreachable (loop always returns or throws), keeps TypeScript happy
  }
}

/** Audit 1-6: StoredFile.path stores absolute paths. In portable layouts, moving the install folder or drive
 *  leaves files/ intact while the ledger points to the old path (causing 404s for attachments/images/avatars).
 *  One-time startup repair: if original path is missing but a matching file (basename or <id><ext>) exists
 *  under files/, rewrite the ledger. Persisted by bootstrap's trailing saveState. */
export function repairRelocatedFilePathsIn(files: StoredFile[], filesDirPath: string): number {
  let repaired = 0;
  for (const f of files) {
    if (f.path && existsSync(f.path)) continue;
    const byBasename = f.path ? join(filesDirPath, basename(f.path)) : "";
    const ext = extname(f.fileName || "") || extname(f.path || "") || "";
    const byId = join(filesDirPath, `${f.id}${ext}`);
    const candidate = byBasename && existsSync(byBasename) ? byBasename : existsSync(byId) ? byId : "";
    if (!candidate) continue; // bytes are genuinely missing; 404 on read is expected
    f.path = candidate;
    repaired++;
  }
  if (repaired > 0) console.log(`[files] Relocated data dir repair: ${repaired} attachment paths updated to current files/`);
  return repaired;
}

function repairRelocatedFilePaths(stateObj: State): number {
  return repairRelocatedFilePathsIn(stateObj.files, filesDir);
}

/** 1-7: migrate inline extracted text from the ledger to sidecar files. Idempotent (field deleted once migrated,
 *  zero work on rerun), no migration flag needed; bootstrap's trailing saveState persists the slimmed ledger. Also clears deprecated extractedAt. */
function migrateExtractedTextToSidecars(stateObj: State): void {
  let moved = 0;
  for (const f of stateObj.files) {
    const legacy = f as StoredFile & { extractedAt?: number };
    if (typeof legacy.extractedText === "string" && legacy.extractedText) {
      writeExtractedTextSidecar(f.id, legacy.extractedText);
      moved++;
    }
    delete legacy.extractedText;
    delete legacy.extractedAt;
  }
  if (moved > 0) console.log(`[files] Migrated ${moved} extracted text entries out of ledger to sidecar cache`);
}

export const FILE_DEDUP_MIGRATION = "file-dedup-2.0";

/** Backup 2.0 batch 5b: one-time deduplication of duplicate-content entries in state.files. Legacy Android zip
 *  imports did not dedup upload/, doubling attachments on every PC<->APP round-trip.
 *  Flow: group size collisions by sha256 -> keep lowest id per group -> rewrite /api/files/<dup>/content refs
 *  in live DB message nodes and settings/generatedImages -> delete duplicate entries and unreferenced physical files.
 *  Rewrite precedes delete so rerunning after any crash is naturally idempotent. Skips without setting flag if
 *  live DB is closed or SQLite migration is incomplete. */
async function migrateFileDedupIfNeeded(stateObj: State): Promise<void> {
  const appliedMigrations = Array.isArray(stateObj.appliedMigrations) ? stateObj.appliedMigrations : [];
  if (appliedMigrations.includes(FILE_DEDUP_MIGRATION)) return;
  if (Array.isArray(stateObj.conversations)) return;
  const db = getConversationsDb();
  if (!db) return;
  try {
    const bySize = new Map<number, { f: StoredFile; path: string }[]>();
    for (const f of stateObj.files) {
      let p = f.path && existsSync(f.path) ? f.path : "";
      if (!p) {
        const ext = extname(f.fileName || "") || extname(f.path || "") || "";
        const fallback = join(filesDir, `${f.id}${ext}`);
        p = existsSync(fallback) ? fallback : "";
      }
      if (!p) continue;
      const size = statSync(p).size;
      const list = bySize.get(size) ?? [];
      list.push({ f, path: p });
      bySize.set(size, list);
    }
    const idMap = new Map<number, number>();
    const dupItems: { f: StoredFile; path: string }[] = [];
    // R1-1: sha256 is synchronous CPU/IO (can take minutes for GB-scale libraries); yield to the event loop
    // per file and update progress so 503/status endpoints remain responsive during migration.
    let hashTotal = 0;
    for (const group of bySize.values()) if (group.length >= 2) hashTotal += group.length;
    let hashed = 0;
    if (hashTotal > 0) setStartupPhase("file-dedup", 0, hashTotal);
    for (const group of bySize.values()) {
      if (group.length < 2) continue;
      const byHash = new Map<string, { f: StoredFile; path: string }[]>();
      for (const item of group) {
        await Bun.sleep(0);
        const h = hashFileSha256(item.path);
        hashed += 1;
        setStartupPhase("file-dedup", hashed, hashTotal);
        if (!h) continue;
        const list = byHash.get(h) ?? [];
        list.push(item);
        byHash.set(h, list);
      }
      for (const same of byHash.values()) {
        if (same.length < 2) continue;
        same.sort((a, b) => a.f.id - b.f.id);
        const kept = same[0]!;
        for (const dup of same.slice(1)) {
          idMap.set(dup.f.id, kept.f.id);
          dupItems.push(dup);
        }
      }
    }
    if (idMap.size > 0) {
      // Rewrite live DB nodes (single transaction); URL ref format is globally unique, so regex-replace node JSON directly.
      const rows = db.prepare("SELECT id, messages FROM pc_message_node").all() as { id: string; messages: string }[];
      const update = db.prepare("UPDATE pc_message_node SET messages = ? WHERE id = ?");
      let changedNodes = 0;
      db.exec("BEGIN");
      try {
        for (const row of rows) {
          const rewritten = rewritePcFileUrlsDeep(row.messages, idMap) as string;
          if (rewritten !== row.messages) {
            update.run(rewritten, row.id);
            changedNodes++;
          }
        }
        db.exec("COMMIT");
      } catch (txErr) {
        db.exec("ROLLBACK");
        throw txErr;
      }
      if (changedNodes > 0) rebuildFtsFromNodeTable(db);
      stateObj.settings = rewritePcFileUrlsDeep(
        stateObj.settings as unknown as JsonValue,
        idMap,
      ) as unknown as typeof stateObj.settings;
      if (Array.isArray(stateObj.generatedImages)) {
        const rewritten = rewritePcFileUrlsDeep(
          stateObj.generatedImages as unknown as JsonValue,
          idMap,
        ) as unknown as typeof stateObj.generatedImages;
        stateObj.generatedImages = rewritten.map((img) =>
          typeof img.fileId === "number" && idMap.has(img.fileId)
            ? { ...img, fileId: idMap.get(img.fileId)! }
            : img,
        );
      }
      const dupIds = new Set(idMap.keys());
      stateObj.files = stateObj.files.filter((f) => !dupIds.has(f.id));
      // Physical cleanup: never delete a path still used by any kept entry.
      const keptPaths = new Set<string>();
      for (const group of bySize.values()) {
        for (const item of group) {
          if (!dupIds.has(item.f.id)) keptPaths.add(item.path);
        }
      }
      let removedFiles = 0;
      for (const dup of dupItems) {
        if (keptPaths.has(dup.path)) continue;
        try {
          unlinkSync(dup.path);
          removedFiles++;
        } catch (rmErr) {
          console.warn("[file-dedup] Failed to delete physical file (entries already merged, correctness unaffected)", dup.path, rmErr);
        }
      }
      console.log(`[file-dedup] Merged ${idMap.size} duplicate attachment entries, rewrote ${changedNodes} message nodes, removed ${removedFiles} physical files`);
    }
    stateObj.appliedMigrations = [...(Array.isArray(stateObj.appliedMigrations) ? stateObj.appliedMigrations : []), FILE_DEDUP_MIGRATION];
    writeSlimStateJsonSyncForMemory(stateObj);
  } catch (err) {
    reportError("persistence", "warn", "Attachment deduplication migration failed; will retry on next startup", err, "dedup_migration_failed");
  }
}

/** 1.3.2 memory migration: move state.memories into pc-data/memory/ (three JSON files).
 *  After migration, state no longer holds memories / nextMemoryId (managed by memoryStore).
 *  S2 safeguards: (a) backup state.json -> pre-memory-split.bak; (b) immediately sync-write slimmed
 *  state.json (bypassing throttle); (c) if memory/ already has data (interrupted prior run), load from
 *  files and backfill the flag without overwriting. */
function migrateMemoryFilesIfNeeded(stateObj: State): void {
  const appliedMigrations = Array.isArray(stateObj.appliedMigrations) ? stateObj.appliedMigrations : [];

  // Already migrated: load from memory/ directory; state does not hold memories/nextMemoryId.
  if (appliedMigrations.includes(MEMORY_FILE_SPLIT_MIGRATION)) {
    memoryStore.load(stateObj);
    delete stateObj.memories;
    delete stateObj.nextMemoryId;
    return;
  }

  // S2 safeguard (c): flag missing but memory/ already has data (crashed between writing files and flag).
  // Do not overwrite: load existing files and backfill the flag to preserve any new user data.
  if (existsSync(globalMemoryPath) || existsSync(assistantMemoryPath) || existsSync(pendingMemoryPath)) {
    const gmfTemp = memoryStore.readFile(globalMemoryPath, { version: 1, nextMemoryId: 1, memories: [] }) as GlobalMemoryFile;
    const amfTemp = memoryStore.readFile(assistantMemoryPath, { version: 1, assistants: [] }) as AssistantMemoryFile;
    const hasData = (Array.isArray(gmfTemp.memories) && gmfTemp.memories.length > 0)
      || (Array.isArray(amfTemp.assistants) && amfTemp.assistants.length > 0);
    if (hasData) {
      console.warn("[memory] Detected partially completed migration (memory/ already has data); loading from files without overwriting");
      memoryStore.load(stateObj);
      stateObj.appliedMigrations = [...appliedMigrations, MEMORY_FILE_SPLIT_MIGRATION];
      delete stateObj.memories;
      delete stateObj.nextMemoryId;
      writeSlimStateJsonSyncForMemory(stateObj);
      return;
    }
  }

  // Normal first-time migration. S2(a): backup state.json -> pre-memory-split.bak (without overwriting existing backup).
  const bakPath = join(dataDir, "state.json.pre-memory-split.bak");
  if (existsSync(statePath) && !existsSync(bakPath)) {
    try {
      copyFileSync(statePath, bakPath);
    } catch (err) {
      reportError("persistence", "warn", "Pre-migration memory backup failed; continuing migration without snapshot fallback", err, "memory_migration_backup_failed");
    }
  }

  const memoriesToMigrate = Array.isArray(stateObj.memories) ? stateObj.memories : [];
  console.log(`[memory] First upgrade: migrating ${memoriesToMigrate.length} memories to memory/ directory...`);
  memoryStore.migrateFromStateMemories(memoriesToMigrate, stateObj.settings.assistants);

  stateObj.appliedMigrations = [...appliedMigrations, MEMORY_FILE_SPLIT_MIGRATION];
  delete stateObj.memories;
  delete stateObj.nextMemoryId;

  // S2(b): immediately sync-write slimmed state.json to persist the flag and stripped memories,
  // minimizing the crash window (aligned with migrateConversationsIfNeeded).
  writeSlimStateJsonSyncForMemory(stateObj);
  console.log("[memory] Memory migration complete");
}

// 0-3/8-4: top-level setState(loadState()) and proxy interceptor setup have been moved to explicit
// orchestration in bootstrap.ts so importing this module has no disk-migration side effects.

async function migrateConversationsIfNeeded(parsed: Partial<State>): Promise<boolean> {
  const appliedMigrations = Array.isArray(parsed.appliedMigrations) ? parsed.appliedMigrations : [];
  if (appliedMigrations.includes(CONVERSATIONS_SQLITE_MIGRATION)) return true;

  let conversationsToMigrate = Array.isArray(parsed.conversations) ? parsed.conversations : [];
  const preSqliteBakPath = join(dataDir, "state.json.pre-sqlite.bak");

  // Plan B fallback: state.json has no conversations, but pre-sqlite.bak does — meaning a prior migration
  // failed and state.json was cleared (defense-in-depth behind performStateSave's flag gate). Refill from .bak.
  // Only runs when migration flag is unset (an empty live DB for a migrated user is a valid empty state).
  if (conversationsToMigrate.length === 0) {
    const fromBak = recoverConversationsFromBak();
    if (fromBak.length > 0) {
      console.log(`[conv-db] Detected failed migration residue: restoring ${fromBak.length} conversations from pre-sqlite.bak`);
      // R4-1: restoring from an older snapshot is a major event and must be surfaced to the user.
      reportError("persistence", "warn", `Detected failed conversation migration residue; restored ${fromBak.length} conversations from snapshot, please verify`, undefined, "migration_residue_recovered", { count: fromBak.length });
      conversationsToMigrate = fromBak;
    }
  }

  // 1) Backup (only when conversations exist, state.json exists, and .bak does not)
  if (conversationsToMigrate.length > 0 && existsSync(statePath) && !existsSync(preSqliteBakPath)) {
    try {
      copyFileSync(statePath, preSqliteBakPath);
    } catch (err) {
      reportError("persistence", "warn", "Pre-migration conversation backup failed; continuing migration without snapshot fallback", err, "conversation_migration_backup_failed");
    }
  }

  // 2) Bulk insert (batched transactions, idempotent; R1-1). Yields between batches so startup status stays responsive.
  if (conversationsToMigrate.length > 0) {
    console.log(`[conv-db] First upgrade: migrating ${conversationsToMigrate.length} conversations into live SQLite DB...`);
    setStartupPhase("migrate-conversations", 0, conversationsToMigrate.length);
    try {
      await migrateConversationsIntoDbBatched(getConversationsDb()!, conversationsToMigrate, 200, (done, total) => setStartupPhase("migrate-conversations", done, total));
      console.log("[conv-db] Conversation migration complete");
    } catch (err) {
      console.error("[conv-db] Conversation migration failed; leaving state.json intact to retry on next startup", err);
      reportError("persistence", "error", "Failed to migrate conversations to live DB; data kept intact, will retry on next startup", err, "conversation_migration_failed");
      return false;
    }
  }

  // 3) Write slimmed state.json (remove conversations + set migration flag)
  parsed.appliedMigrations = [...appliedMigrations, CONVERSATIONS_SQLITE_MIGRATION];
  delete (parsed as { conversations?: Conversation[] }).conversations;
  try {
    writeSlimStateJsonSync(parsed);
  } catch (err) {
    reportError("persistence", "warn", "Failed to write slimmed settings file after migration; runtime unaffected", err, "slim_state_after_migration_failed");
  }
  return true;
}

/** Synchronous temp+rename write for slimmed state.json during loadState startup. */

/** Read conversations from state.json.pre-sqlite.bak (last-resort fallback when live DB is corrupt). */
function recoverConversationsFromBak(): Conversation[] {
  const bakPath = join(dataDir, "state.json.pre-sqlite.bak");
  try {
    if (!existsSync(bakPath)) return [];
    const bakParsed = JSON.parse(readFileSync(bakPath, "utf8")) as Partial<State>;
    return Array.isArray(bakParsed.conversations) ? bakParsed.conversations : [];
  } catch (err) {
    reportError("persistence", "error", "Failed to restore conversation migration snapshot", err, "sqlite_backup_restore_failed");
    return [];
  }
}

function probeConversationsDbOrRecover(): void {
  const db = getConversationsDb();
  if (!db) return;
  try {
    countConversations(db);
  } catch (err) {
    console.error("[conv-db] Live DB read failed; attempting refill from state.json.pre-sqlite.bak", err);
    reportError("persistence", "error", "Failed to read conversation DB; refilling from migration backup", err, "live_db_unreadable");
    const fromBak = recoverConversationsFromBak();
    if (fromBak.length === 0) return;
    try {
      resetConversationsDbTo(fromBak);
      console.error(`[conv-db] Refilled ${fromBak.length} conversations from pre-sqlite.bak`);
    } catch (err2) {
      // Both read and write failed: DB unusable, session starts empty; .bak preserved for manual salvage
      reportError("persistence", "error", "Failed to refill conversation DB; conversation list is empty this run, data remains in migration snapshot", err2, "live_db_refill_failed");
    }
  }
}
