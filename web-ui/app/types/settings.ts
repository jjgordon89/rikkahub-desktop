// R8-4: Single source of truth for top-level Settings in pc-server/foundation/types/settings.
// Server stores Android pass-through domains as JsonValue; this file re-exports matching types
// and applies UI view refinements listed in VIEW-REFINED below.



import type {
  AsrProvider,
  Model as ServerModel,
  TtsProvider,
} from "@server/foundation/types";
import type { Settings as ServerSettings } from "@server/foundation/types/settings";

// Identical on both sides: direct type-only re-export from pc-server/foundation/types.
export type {
  AssistantMemoryGroup,
  MemoryEntry,
  MemorySettings,
  MemorySnapshot,
  PendingEntry,
  ProxyConfig,
  ProxyMode,
  S3Config,
  WebDavConfig,
  WriteStrategy,
} from "@server/foundation/types";

/**
 * Display settings — user nickname, avatar, theme, fonts and other purely visual preferences.
 * Server stores Record<string, JsonValue> (Android pass-through + pcOnlyDisplayFields stripping);
 * this is the frontend view shape.
 */
export interface DisplaySetting {
  userNickname: string;
  userAvatar?: AssistantAvatar;
  showUserAvatar: boolean;
  showAssistantBubble?: boolean;
  showModelIcon?: boolean;
  showModelName: boolean;
  showTokenUsage: boolean;
  showThinkingContent: boolean;
  autoCloseThinking: boolean;
  codeBlockAutoWrap: boolean;
  codeBlockAutoCollapse: boolean;
  showLineNumbers: boolean;
  sendOnEnter: boolean;
  enableAutoScroll: boolean;
  fontSizeRatio: number;
  /**
   * UI font scale factor (applied to <html> root font-size, scaling all rem units). PC-only.
   * null / unset = no scaling (16px default). Recommended range 0.85-1.20.
   * Stripped on backup export via pcOnlyDisplayFields; invisible to Android.
   */
  uiFontSize?: number | null;
  uiFontFamily?: string;
  chatFontFamily?: string;
  uiFontFamilyCss?: string;
  chatFontFamilyCss?: string;
  // Separate Latin/CJK font fields: CJK is optional (falls back to Latin chain when empty).
  // Stored as pass-through strings; older data without them behaves identically.
  uiFontFamilyCjk?: string;
  uiFontFamilyCjkCss?: string;
  chatFontFamilyCjk?: string;
  chatFontFamilyCjkCss?: string;
  pasteLongTextAsFile: boolean;
  pasteLongTextThreshold: number;
  /** TTS filter: read quoted dialogue only (skip narration/actions). Byte-matches Android displaySetting. */
  ttsOnlyReadQuoted?: boolean;
  /** TTS filter: skip parenthetical notes/tone cues. Byte-matches Android displaySetting. */
  ttsOnlyReadOutsideBrackets?: boolean;
  /** User-resizable chat input min-height in px (null = default). PC-only. */
  chatInputHeight?: number | null;
  /** Topic 8: authoritative storage for UI theme and language (previously in origin-scoped localStorage).
   *  PC-only; stripped on Android backup export via pcOnlyDisplayFields. */
  themeMode?: "light" | "dark" | "system";
  colorTheme?: string;
  userThemes?: { id: string; name: string; css: { light: string; dark: string } }[];
  language?: string;
  [key: string]: unknown;
}

export interface AssistantTag {
  id: string;
  name: string;
}

export interface AssistantAvatar {
  type?: string;
  content?: string;
  url?: string;
  [key: string]: unknown;
}

export interface AssistantQuickMessage {
  title: string;
  content: string;
}

export interface QuickMessage {
  id: string;
  title: string;
  content: string;
}

export interface ModeInjectionProfile {
  id: string;
  name: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface LorebookProfile {
  id: string;
  name: string;
  description?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface McpToolOverride {
  enable?: boolean;
  needsApproval?: boolean;
}

export interface AssistantProfile {
  id: string;
  chatModelId?: string | null;
  reasoningLevel?: string | null;
  mcpServers?: string[];
  // Per-assistant overrides for individual MCP tools. See Assistant.mcpToolOverrides in
  // pc-server/foundation/types for the full semantics.
  // Shape: { [serverId]: { [toolName]: { enable?, needsApproval? } } }.
  mcpToolOverrides?: Record<string, Record<string, McpToolOverride>>;
  modeInjectionIds?: string[];
  lorebookIds?: string[];
  allowConversationSystemPrompt?: boolean;
  // Topic 9: per-conversation prompt injection (aligns with Android Assistant.allowConversationPromptInjection).
  // When enabled, modeInjectionIds/lorebookIds are read from the conversation instead.
  allowConversationPromptInjection?: boolean;
  name: string;
  systemPrompt?: string;
  messageTemplate?: string;
  avatar?: AssistantAvatar;
  useAssistantAvatar?: boolean;
  tags: string[];
  quickMessageIds?: string[];
  [key: string]: unknown;
}

export interface McpToolOption {
  enable: boolean;
  name: string;
  description?: string | null;
  needsApproval?: boolean;
  [key: string]: unknown;
}

export interface McpCommonOptions {
  enable: boolean;
  name: string;
  tools: McpToolOption[];
  [key: string]: unknown;
}

export interface McpServerConfig {
  id: string;
  type?: string;
  commonOptions: McpCommonOptions;
  [key: string]: unknown;
}

// Single source from server Model.type ("CHAT" | "IMAGE" | "EMBEDDING").
export type ModelType = ServerModel["type"];
// PC keeps the wider Modality list (AUDIO/VIDEO/DOCUMENT) for forward-compat with providers
// that already accept those — Android only has TEXT/IMAGE today but we don't want PC to ship
// narrower than the upstream API allows. Server stores string[]; this union narrows it for the UI.
export type ModelModality = "TEXT" | "IMAGE" | "AUDIO" | "VIDEO" | "DOCUMENT";
export type ModelAbility = "TOOL" | "REASONING";

// Mirrors Android's `BuiltInTools` sealed class (`@SerialName("search" | "url_context" | "image_generation")`).
// The string is the canonical id sent to the provider when invoking the tool.
export type BuiltInToolType = "search" | "url_context" | "image_generation";

export interface BuiltInTool {
  type?: BuiltInToolType | string;
  [key: string]: unknown;
}

// Mirrors Android's `CustomHeader` (Provider.kt:103).
export interface CustomHeader {
  name: string;
  value: string;
}

// Mirrors Android's `CustomBody` (Provider.kt:109). `value` is intentionally `unknown` because
// the upstream stores a raw `JsonElement` — could be string, number, bool, object, or array.
export interface CustomBody {
  key: string;
  value: unknown;
}

// Mirrors Android's `Model.providerOverwrite: ProviderSetting?`. When set, a per-model
// override replaces the model's parent provider entirely at request-build time — useful
// when one model in a provider needs a different baseUrl / API key (e.g. routing through
// a custom OpenAI-compatible gateway for just that model).
//
// The four fields below are the minimum we surface in the UI. The backend stores and
// reads whatever else is here too (the catch-all `[key: string]: unknown` covers future
// fields like custom headers per-override).
export interface ProviderOverwrite {
  type: "openai" | "claude" | "google" | string;
  name: string;
  baseUrl: string;
  apiKey: string;
  [key: string]: unknown;
}

export interface ProviderModel {
  id: string;
  modelId: string;
  displayName: string;
  type: ModelType;
  inputModalities?: ModelModality[];
  outputModalities?: ModelModality[];
  abilities?: ModelAbility[];
  tools?: BuiltInTool[];
  customHeaders?: CustomHeader[];
  customBodies?: CustomBody[];
  /**
   * Per-model provider override. `null` / `undefined` means "use the parent provider".
   * When set, the entire upstream request (baseUrl, apiKey, etc.) goes through this
   * override instead. See findModel in pc-server/model-providers/index.ts for the
   * request-build merge logic.
   */
  providerOverwrite?: ProviderOverwrite | null;
  /**
   * `true` for models added via the manual "+" dialog. Used to decide whether to lock the
   * `modelId` field in the edit dialog: manually-added models keep editable IDs (the user
   * owns them); models fetched from the provider list have their ID locked because the value
   * is sent verbatim to the upstream API and editing it would silently break request routing.
   *
   * Existing/back-compat models (no flag) are treated as fetched → locked.
   */
  manuallyAdded?: boolean;
  [key: string]: unknown;
}

export interface ProviderProfile {
  id: string;
  enabled: boolean;
  name: string;
  models: ProviderModel[];
  promptCaching?: boolean;
  promptCacheTtl?: "5m" | "1h";
  /** OpenAI providers only — send prompt_cache_key=conversationId to improve cache hit rate (Topic 12). Off by default. */
  promptCacheKey?: boolean;
  /** OpenAI providers only — whether to send reasoning_content back in history replay (default on). Aligns with Android e63d017. */
  includeHistoryReasoning?: boolean;
  /** Google providers only — use Interactions API (POST /interactions, stateless step replay with
   *  thought/function_call signature fidelity). Default off = generateContent. Aligns with Android 2cd62ad2. */
  useInteractionsApi?: boolean;
  /** Provider-level custom headers (aligns with Android ProviderSetting.customHeaders, #1952): applied to all
   *  requests at lowest priority (overridden by assistant/model headers). Entries are {name, value}. */
  customHeaders?: CustomHeader[];
  /** Auth mode: defaults to "apiKey"; when "oauth", credentials stay on server and frontend sees oauthStatus. */
  authMode?: "apiKey" | "oauth";
  /** OAuth sign-in status (sanitized view after stripAuthSecrets, never contains tokens).
   *  Also present when signedIn: false so login cards can display workspace-only/compliance notices beforehand. */
  oauthStatus?: {
    signedIn: boolean;
    flow: string;
    signedInAt: number;
    expiresAt?: number;
    accountId?: string;
    /** false = workspace-only (Claude Pro/Max): excluded from chat model picker, shows compliance notice. */
    chatCapable?: boolean;
  };
  [key: string]: unknown;
}

export interface SearchServiceOption {
  id: string;
  type?: string;
  [key: string]: unknown;
}

// ASR/TTS provider: re-exported from server AsrProvider/TtsProvider with index signature for pass-through.

export type AsrProviderType = AsrProvider["type"];
export type AsrProviderProfile = AsrProvider & { [key: string]: unknown };
export type TtsProviderType = TtsProvider["type"];
export type TtsProviderProfile = TtsProvider & { [key: string]: unknown };

/**
 * In-app hotkey action IDs. Must match keys in server defaultSettings().keybindings
 * and frontend DEFAULT_KEYBINDINGS in lib/hotkeys.ts.
 */
export type KeybindingAction =
  | "newConversation"
  | "prevConversation"
  | "nextConversation"
  | "renameConversation"
  | "searchConversations"
  | "openSettings"
  | "openImageGeneration"
  | "zoomInOut";

/** Single keybinding. keys is a token array (e.g. ["Ctrl","N"]); zoomInOut omits keys (scroll wheel). */
export interface KeybindingEntry {
  keys?: string[];
  enabled: boolean;
}

/**
 * VIEW-REFINED list: top-level keys stored as pass-through JsonValue on server
 * and refined to UI view shapes here.
 */
type ViewRefinedKey =
  | "displaySetting"
  | "keybindings"
  | "providers"
  | "assistants"
  | "assistantTags"
  | "mcpServers"
  | "searchServices"
  | "quickMessages"
  | "modeInjections"
  | "lorebooks"
  | "asrProviders"
  | "ttsProviders";

/**
 * Global app settings. The backend pushes the full object via the `/api/events` channel
 * (settings event) whenever any field changes, and the SPA mirrors it into the Zustand
 * settings slice. Top-level keys follow server Settings (normalizeState guarantees all fields present);
 * only ViewRefinedKey entries are replaced with frontend view shapes.
 */
export interface Settings extends Omit<ServerSettings, ViewRefinedKey> {
  displaySetting: DisplaySetting;
  /** In-app keybindings. PC-only (stripped on backup export, invisible to Android). */
  keybindings: Partial<Record<KeybindingAction, KeybindingEntry>>;
  providers: ProviderProfile[];
  assistants: AssistantProfile[];
  assistantTags: AssistantTag[];
  mcpServers: McpServerConfig[];
  searchServices: SearchServiceOption[];
  quickMessages: QuickMessage[];
  modeInjections: ModeInjectionProfile[];
  lorebooks: LorebookProfile[];
  asrProviders: AsrProviderProfile[];
  ttsProviders: TtsProviderProfile[];
}
