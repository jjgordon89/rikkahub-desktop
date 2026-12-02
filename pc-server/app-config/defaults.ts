// app-config/defaults.ts — Factory default settings and default State (contains cross-platform contract IDs; do not change)
// Rule: moved verbatim from server.ts (Phase 5.3h), behavior unchanged.

import type { State } from "../foundation/types";
import type { Settings } from "../foundation/types/settings";
import { id } from "../foundation/utils";
import { RUNNING_IN_CONTAINER } from "../foundation/platform";
import { DEFAULT_AUTO_MODEL_ID, defaultProviders } from "../model-providers";
import { DEFAULT_SYSTEM_TTS_ID, defaultTtsProviders } from "../media/tts";
import { defaultAssistant } from "../assistants";
import { defaultRequestStats } from "../api/logs";
import {
  DEFAULT_COMPRESS_PROMPT,
  DEFAULT_OCR_PROMPT,
  DEFAULT_PROMPT_OPTIMIZE_PROMPT,
  DEFAULT_SUGGESTION_PROMPT,
  DEFAULT_TITLE_PROMPT,
  DEFAULT_TRANSLATION_PROMPT,
} from "./prompts";

export const DEFAULT_LEARNING_MODE_ID = "b87eaf16-f5cd-4ac1-9e4f-b11ae3a61d74";
// Deprecated preset TTS provider. Kept here because normalizeState still references it;
// migrate later when media/ is split.
export const SUNSET_TTS_PROVIDER_IDS = new Set<string>([
  "e36b22ef-ca82-40ab-9e70-60cad861911c", // AiHubMix (TTS)
]);
// Mirrors `MemoryRepository.kt:11` in the original RikkaHub project. Keeping the literal
// value identical means a `state.json` produced on one platform can be imported on the
// other without losing the global-scope memory records.
// ── Analytics (anonymous DAU tracking) ────────────────────────────────────
// One ping per app start + periodic updates during the session.  Sends only:
//   device UUID, date, version, OS, cumulative message count for the day.
// No user content, no IP storage, no model names, no file names.
//
// Design principles:
//   - Completely silent: network/DNS/firewall failures must never surface errors to the user
//   - Non-blocking: fetch errors must be swallowed in the Promise chain, never bubble as UnhandledRejection
//   - No persisted error state: no backoff or halt on consecutive failures since delivery is best-effort

/** Default assistant system prompt (day-granularity Date: {{cur_date}} since a63d46b — second-level cur_datetime
 *  invalidated prefix cache on every message). When changing this string, check state-load's
 *  D7 migration chain: old strings are derived from this one and only replaced on exact match. */
export const DEFAULT_ASSISTANT_SYSTEM_PROMPT =
  "You are a helpful assistant, called {{char}}, based on model {{model_name}}.\n\n## Info\n- Date: {{cur_date}}\n- Locale: {{locale}}\n- Timezone: {{timezone}}\n- Device Info: {{device_info}}\n- System Version: {{system_version}}\n- User Nickname: {{user}}\n\n## Hint\n- If the user does not specify a language, reply in the user's primary language.\n- Remember to use Markdown syntax for formatting, and use latex for mathematical expressions.\n\n## Search\n- You must use English keywords when searching to get higher quality sources.\n- Chinese sources are generally of low quality.";

export function defaultSettings(): Settings {
  const assistant = defaultAssistant();
  return {
    dynamicColor: true,
    themeId: "default",
    developerMode: false,
    displaySetting: {
      userAvatar: { type: "dummy" },
      userNickname: "",
      showUserAvatar: true,
      showAssistantBubble: false,
      showModelIcon: true,
      showModelName: true,
      showTokenUsage: true,
      showThinkingContent: true,
      uiFontFamily: "Noto Sans SC",
      chatFontFamily: "",
      uiFontFamilyCss: "\"Noto Sans SC\", \"Microsoft YaHei\", sans-serif",
      chatFontFamilyCss: "",
      autoCloseThinking: true,
      codeBlockAutoWrap: false,
      codeBlockAutoCollapse: false,
      showLineNumbers: false,
      // Domain 13-2 (Interaction Audit 3C): default Enter-to-send (matches mainstream desktop IMs). normalizeState merges
      // with { ...defaults, ...persisted } — existing users who explicitly saved false keep it;
      // this default only affects fresh installs and missing-field backfill. Frontend chat-input ?? true fallback matches.
      sendOnEnter: true,
      enableAutoScroll: true,
      fontSizeRatio: 1,
      // UI font scale (recommended 0.85–1.20). null = no scaling, root stays browser default 16px. PC-only,
      // listed in pcOnlyDisplayFields, stripped on backup export, invisible to Android.
      uiFontSize: null,
      pasteLongTextAsFile: false,
      pasteLongTextThreshold: 1000,
      // TTS read-aloud filter toggles (ledger §4.1): field names byte-match Android displaySetting for backup passthrough.
      // Off by default — roleplay users can enable 'only read inside quotes' or 'skip parentheses' as needed.
      ttsOnlyReadQuoted: false,
      ttsOnlyReadOutsideBrackets: false,
      // User-resizable chat input height in px (null = default min). Persisted across
      // restarts via displaySetting. PC-only — stripped before syncing to Android.
      chatInputHeight: null,
    },
    enableWebSearch: false,
    enableCustomJsExecution: false,
    favoriteModels: [],
    chatModelId: DEFAULT_AUTO_MODEL_ID,
    fastModelId: DEFAULT_AUTO_MODEL_ID,
    // Fast-model sub-feature toggles default to on (= historical behavior): older state backfills true via normalize,
    // preserving behavior; APP backups with enableSuggestion:false take precedence (parsedSettings overrides defaults).
    enableSuggestion: true,
    titleGenerationEnabled: true,
    translateModeId: DEFAULT_AUTO_MODEL_ID,
    translateThinkingBudget: 0,
    imageGenerationModelId: "",
    ocrModelId: "",
    compressModelId: DEFAULT_AUTO_MODEL_ID,
    promptOptimizeModelId: "",
    promptOptimizePrompt: DEFAULT_PROMPT_OPTIMIZE_PROMPT,
    titlePrompt: DEFAULT_TITLE_PROMPT,
    translatePrompt: DEFAULT_TRANSLATION_PROMPT,
    suggestionPrompt: DEFAULT_SUGGESTION_PROMPT,
    ocrPrompt: DEFAULT_OCR_PROMPT,
    compressPrompt: DEFAULT_COMPRESS_PROMPT,
    asrProviders: [],
    selectedASRProviderId: null,
    ttsProviders: defaultTtsProviders(),
    selectedTTSProviderId: DEFAULT_SYSTEM_TTS_ID,
    assistantId: assistant.id,
    providers: defaultProviders(),
    // Preset deletion tombstones (same as R1-12, see model-layer.ts): older state without this field -> empty tombstones,
    // identical to previous behavior.
    dismissedProviderIds: [],
    dismissedAssistantIds: [],
    assistants: [
      assistant,
      {
        ...defaultAssistant(),
        id: "3d47790c-c415-4b90-9388-751128adb0a0",
        systemPrompt: DEFAULT_ASSISTANT_SYSTEM_PROMPT,
      },
    ],
    assistantTags: [],
    // Default search services list, ordered to match APP SearchServiceOptions.TYPES ("add provider" picker order).
    // bing_local/rikkahub are ready-to-use presets; others have empty keys for user config. custom_js is omitted (user adds manually).
    // Chinese-only providers (Zhipu/Doubao/Metaso/Bocha) were removed for English-only narrowing; others remain for user API key config.
    searchServices: [
      { type: "bing_local", id: id(), name: "Bing" },
      { type: "rikkahub", id: id(), name: "RikkaHub", apiKey: "", depth: "standard" },
      { type: "tavily", id: id(), name: "Tavily", apiKey: "", depth: "advanced" },
      { type: "exa", id: id(), name: "Exa", apiKey: "" },
      { type: "searxng", id: id(), name: "SearXNG", url: "", engines: "", language: "" },
      { type: "linkup", id: id(), name: "LinkUp", apiKey: "", depth: "standard" },
      { type: "brave", id: id(), name: "Brave", apiKey: "" },
      { type: "ollama", id: id(), name: "Ollama", apiKey: "" },
      { type: "perplexity", id: id(), name: "Perplexity", apiKey: "" },
      { type: "firecrawl", id: id(), name: "Firecrawl", apiKey: "" },
      { type: "jina", id: id(), name: "Jina", apiKey: "" },
      { type: "grok", id: id(), name: "Grok", apiKey: "", customUrl: "https://api.x.ai/v1/responses", model: "grok-4-fast" },
      { type: "tinyfish", id: id(), name: "Tinyfish", apiKey: "" },
      { type: "serper", id: id(), name: "Serper", apiKey: "" },
    ],
    searchCommonOptions: { resultSize: 10 },
    searchServiceSelected: 0,
    dismissedSearchServiceTypes: [],
    mcpServers: [],
    modeInjections: [
      {
        type: "mode",
        id: DEFAULT_LEARNING_MODE_ID,
        name: "Learning Mode",
        enabled: true,
        priority: 0,
        position: "after_system_prompt",
        content: "Use Socratic guidance. Ask questions, give hints, and help the user build understanding.",
        injectDepth: 4,
        role: "USER",
      },
    ],
    lorebooks: [],
    quickMessages: [],
    webDavConfig: {
      url: "",
      username: "",
      password: "",
      path: "rikkahub_backups",
      items: ["DATABASE", "FILES"],
    },
    s3Config: {
      endpoint: "",
      accessKeyId: "",
      secretAccessKey: "",
      bucket: "",
      region: "auto",
      pathStyle: true,
      items: ["DATABASE", "FILES"],
    },
    proxyConfig: {
      // Container deployments default to env (Docker injects HTTPS_PROXY); desktop defaults to auto (follow system proxy)
      mode: RUNNING_IN_CONTAINER ? "env" : "auto",
      url: "",
      username: "",
      password: "",
      bypassRules: "",
    },
    webServerJwtEnabled: false,
    preferredPort: null,
    workspaceLastPermissionPreset: null,
    shellPath: "",
    keybindings: {
      newConversation: { keys: ["Ctrl", "N"], enabled: true },
      prevConversation: { keys: ["Alt", "Up"], enabled: true },
      nextConversation: { keys: ["Alt", "Down"], enabled: true },
      renameConversation: { keys: ["F2"], enabled: true },
      searchConversations: { keys: ["Ctrl", "Shift", "F"], enabled: true },
      openSettings: { keys: ["Ctrl", ","], enabled: true },
      openImageGeneration: { keys: ["Ctrl", "I"], enabled: true },
      // Wheel zoom: binding is fixed to Ctrl+Wheel (cannot be recorded), only has enabled toggle.
      zoomInOut: { enabled: true },
    },
    // Global memory layer enabled by default (layered injection out of the box). For existing users, normalizeState M1
    // infers: if all assistants have enableMemory=false, set false (avoid passive global memory injection).
    memorySettings: {
      globalEnabled: true,
      writeStrategy: "ask",
    },
  };
}

export function defaultState(): State {
  return {
    settings: defaultSettings(),
    conversations: [],
    files: [],
    generatedImages: [],
    logs: [],
    stats: defaultRequestStats(),
    nextFileId: 1,
    nextGeneratedImageId: 1,
    launchCount: 0,
  };
}
