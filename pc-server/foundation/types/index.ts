// foundation/types.ts — shared types (extracted from server.ts)
// Discipline: types only, no runtime values or side effects.

import type { Settings } from "./settings";
import type { MessagePart } from "./parts";

export * from "./parts";
export * from "./dto";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined };

export interface Model {
  id: string;
  modelId: string;
  displayName: string;
  type: "CHAT" | "IMAGE" | "EMBEDDING";
  inputModalities: string[];
  outputModalities: string[];
  abilities: string[];
  tools: JsonValue[];
  // Optional persisted fields below (passed through by normalize/enrichModel; absent in legacy data).
  // Aligned with Android Model.kt; web-ui ProviderModel is its UI view shape.
  customHeaders?: JsonValue[];
  customBodies?: JsonValue[];
  /** Per-model provider override: when non-empty, replaces parent provider during request building (see model-providers findModel). */
  providerOverwrite?: Partial<Provider> | null;
  /** Manually added ("+") model (user-editable modelId); fetched models omit this flag and lock id in UI. */
  manuallyAdded?: boolean;
}

// ── Subscription provider login (OAuth) ───────────────────────────────────
// Flow id matches pi-ai built-in provider id (e.g. openai-codex) — shared key across us, pi,
// and dsh llm-pi-ai/<id> records. credential stores opaque pi-ai OAuthCredential JSON
// (access/refresh/expires + vendor fields); only model-providers/auth/ refreshes tokens.
// (OpenRouter is balance-based, not subscription; see model-providers/auth/flows.ts.)
export type OAuthFlowId = "openai-codex" | "kimi-coding" | "github-copilot" | "xai" | "anthropic";

export interface ProviderOAuth {
  flow: OAuthFlowId;
  /** Opaque pi-ai OAuthCredential JSON. Refresh token is long-lived: never sent to frontend
   *  (stripped to oauthStatus by stripAuthSecrets) and stripped on PC->APP export. */
  credential: Record<string, JsonValue>;
  signedInAt: number;
}

export interface Provider {
  type: "openai" | "google" | "claude";
  id: string;
  enabled: boolean;
  name: string;
  builtIn: boolean;
  shortDescription: string;
  description: string;
  apiKey: string;
  // Subscription login: defaults to "apiKey" (transparent to legacy data); when "oauth", credentials
  // live in oauth and apiKey is always empty. Provider.type enum is unchanged (cross-platform contract).
  authMode?: "apiKey" | "oauth";
  oauth?: ProviderOAuth;
  baseUrl: string;
  chatCompletionsPath?: string;
  useResponseApi?: boolean;
  // Aligned with Android ProviderSetting.Google.useInteractionsApi: enables Interactions API
  // (POST /interactions) for google providers; defaults to false (uses generateContent).
  useInteractionsApi?: boolean;
  // Aligned with Android ProviderSetting.responsesPath: request path for Responses API,
  // defaults to /responses when useResponseApi is enabled (mutually exclusive with chatCompletionsPath).
  responsesPath?: string;
  // Aligned with Android commit e63d017: whether OpenAI provider sends assistant reasoning_content
  // back in history replay. Defaults to true; can be disabled for proxies that reject this field.
  includeHistoryReasoning?: boolean;
  promptCaching?: boolean;
  promptCacheTtl?: "5m" | "1h";
  // Topic 12: Attach prompt_cache_key=<conversationId> on OpenAI requests to improve cache affinity.
  // Off by default because some third-party compatible endpoints reject unknown fields with 400.
  promptCacheKey?: boolean;
  testPassed?: boolean;
  testPassedAt?: number;
  // Provider-level custom HTTP headers (aligned with Android ProviderSetting.customHeaders).
  // Applies to all requests for this provider at lowest precedence (overridden by assistant/model headers).
  customHeaders?: JsonValue[];
  models: Model[];
  balanceOption: {
    enabled: boolean;
    apiPath: string;
    resultPath: string;
  };
}

export interface WebDavConfig {
  url: string;
  username: string;
  password: string;
  path: string;
  items: string[];
}

export interface S3Config {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
  pathStyle: boolean;
  items: string[];
}

export type ProxyMode = "auto" | "manual" | "direct" | "env";

export interface ProxyConfig {
  // Proxy mode:
  // - auto: follow system proxy (Windows registry / GNOME gsettings) with liveness fallback
  // - manual: use fixed proxy url with liveness fallback
  // - direct: force direct connection, ignoring system proxy
  // - env: controlled by HTTPS_PROXY/HTTP_PROXY env vars (Docker), read-only in UI
  mode: ProxyMode;
  // Proxy URL for manual mode (ignored in auto/direct/env). Empty string in manual mode means direct.
  url: string;
  // Optional HTTP basic auth credentials, applied as `http://user:pass@host:port` when
  // forwarding to upstream APIs. Only effective in manual mode.
  username: string;
  password: string;
  // Proxy bypass rules: comma-separated domain/wildcard list that connects directly.
  // Example: "*.internal.corp,10.0.0.0/8,git.company.com". localhost/127.0.0.1/::1 always bypass.
  // Only effective for mode=auto/manual; ignored for env/direct.
  bypassRules: string;
  // Custom User-Agent (aligned with Android networkSetting.userAgent). Empty uses default
  // RikkaHub-Desktop/<version>. Stripped from Android settings.json export; preserved in pc-backup.json.
  userAgent?: string;
}

export interface Assistant {
  id: string;
  chatModelId: string | null;
  name: string;
  avatar: Record<string, JsonValue>;
  useAssistantAvatar: boolean;
  tags: string[];
  systemPrompt: string;
  temperature: number | null;
  topP: number | null;
  // Topic 3 F-1: Aligned with Android Assistant.contextMessageLimit (max context messages, 0 = unlimited).
  // Legacy contextMessageSize is migrated once by normalizeState.
  contextMessageLimit: number;
  streamOutput: boolean;
  enableMemory: boolean;
  useGlobalMemory: boolean;
  enableRecentChatsReference: boolean;
  messageTemplate: string;
  presetMessages: JsonValue[];
  quickMessageIds: string[];
  regexes: JsonValue[];
  reasoningLevel: string;
  maxTokens: number | null;
  customHeaders: JsonValue[];
  customBodies: JsonValue[];
  mcpServers: string[];
  // Per-assistant MCP-tool overrides. Outer key = MCP server id, inner key = tool name, value
  // = { enable?: boolean, needsApproval?: boolean }. PC-only extension (Android's McpPicker
  // is server-level only). Override semantics:
  //   - global tool.enable === false  → tool hidden everywhere, override irrelevant
  //   - global tool.enable === true && override.enable === false  → tool not exposed to the
  //     model for THIS assistant (other assistants still see it)
  //   - override.needsApproval !== undefined  → overrides the global per-tool needsApproval
  //     for THIS assistant (true forces approval prompt, false skips it)
  //   - missing override entry → behave as the global tool definition
  // Default `{}` = inherit everything from the global tool list.
  mcpToolOverrides: Record<string, Record<string, { enable?: boolean; needsApproval?: boolean }>>;
  localTools: JsonValue[];
  background: string | null;
  backgroundOpacity: number;
  modeInjectionIds: string[];
  lorebookIds: string[];
  enabledSkills: string[];
  enableTimeReminder: boolean;
  allowConversationSystemPrompt: boolean;
  /** Topic 9: Allow conversation-level prompt injections / lorebooks (aligned with Android
   *  Assistant.allowConversationPromptInjection). Replaces assistant-level sets when enabled. */
  allowConversationPromptInjection: boolean;
}

/** ASR discriminators natively supported on desktop (single source of truth, verified by android-contract-sync.test.ts). */
export const PC_KNOWN_ASR_TYPES = ["openai_realtime", "dashscope", "volcengine"] as const;
export type PcNativeAsrType = (typeof PC_KNOWN_ASR_TYPES)[number];

/** Cross-platform ASR type enum (Android has openai_realtime/dashscope/volcengine/mimo/step).
 *  Widened to string so unimplemented mobile-only types (mimo/step) round-trip intact through
 *  import/export without being silently reset; runtime guards handle recognition and fallback. */
export interface AsrProvider {
  type: PcNativeAsrType | (string & {});
  id: string;
  name: string;
  apiKey: string;
  websocketUrl: string;
  model?: string;
  language?: string;
  prompt?: string;
  sampleRate?: number;
  vadThreshold?: number;
  prefixPaddingMs?: number;
  silenceDurationMs?: number;
  resourceId?: string;
}

export interface TtsProvider {
  // Cross-platform enum: PC backups are deserialized by Android kotlinx.serialization, so new values
  // must match Android TTSProviderSetting @SerialName verbatim. Widened to string so mobile-only types
  // round-trip intact without being reset to "system"; runtime registry guards handle fallback.
  type:
    | "system" | "openai" | "gemini" | "minimax" | "qwen" | "groq" | "xai" | "mimo"
    | "elevenlabs" | "step" | "fish-audio" | "volcengine"
    | (string & {});
  id: string;
  name: string;
  apiKey: string;
  baseUrl: string;
  model?: string;
  voice?: string;
  voiceName?: string;
  voiceId?: string;
  language?: string;
  // languageType is only used by legacy qwen3-tts; qwen-audio-3.0+ uses format/sampleRate (kept for compatibility).
  languageType?: string;
  emotion?: string;
  speed?: number;
  speechRate?: number;
  pitch?: number;
  // Audio format and sample rate for qwen-audio-3.0 / fish-audio / step.
  format?: string;
  sampleRate?: number;
  // elevenlabs
  stability?: number;
  similarityBoost?: number;
  // step (camelCase protocol; instruction only applies to stepaudio-2.5-tts)
  responseFormat?: string;
  volume?: number;
  instruction?: string;
  // fish-audio (referenceId = cloned voice; prosody uses speed)
  referenceId?: string;
  temperature?: number;
  topP?: number;
  chunkLength?: number;
  normalize?: boolean;
  latency?: string;
  // volcengine (Doubao TTS; speaker = voice ID, resourceId tied to provisioned service)
  speaker?: string;
  resourceId?: string;
}

export interface Message {
  id: string;
  role: "USER" | "ASSISTANT" | "SYSTEM" | "TOOL";
  parts: MessagePart[];
  annotations: JsonValue[];
  createdAt: string;
  finishedAt: string | null;
  modelId: string | null;
  usage: JsonValue | null;
  translation: string | null;
}

export interface MessageNode {
  id: string;
  messages: Message[];
  selectIndex: number;
}

export interface AssistantMemory {
  id: number;
  assistantId: string;
  content: string;
  createdAt: number;
  updatedAt: number;
}

// Memory write strategy when the model proposes a memory:
// - "ask": enqueue for user confirmation (default)
// - "always_assistant": save directly to current assistant memory (falls back to ask if disabled)
// - "always_global": save directly to global memory (falls back to ask if disabled)
// - "readonly": do not expose write tool, only inject existing memories
export type WriteStrategy = "ask" | "always_assistant" | "always_global" | "readonly";

export interface MemorySettings {
  globalEnabled: boolean;       // Enable global memory layer (inject + writable)
  writeStrategy: WriteStrategy;
}

export interface Conversation {
  id: string;
  assistantId: string;
  systemPrompt: string | null;
  title: string;
  messages: MessageNode[];
  chatSuggestions: string[];
  isPinned: boolean;
  createAt: number;
  updateAt: number;
  /** Topic 9: Conversation-level prompt injection / lorebook ids (effective only when assistant
   *  enables allowConversationPromptInjection). Defaults to empty. */
  modeInjectionIds?: string[];
  lorebookIds?: string[];
  /** Workspace ownership (agent mode). null/absent = chat mode. Bound at creation, PC DB only
   *  (excluded from Android export whitelist; degrades to normal chat on Android). */
  workspaceId?: string | null;
  /** Per-conversation working directory (absolute path within workspace root). null = workspace root. */
  workspaceCwd?: string | null;
  /** P7 conversation data unification: engine-neutral compaction records ({cutMessageId, summary,
   *  tokensBefore, createdAt}) stored in SQLite. Messages from cutMessageId onward are kept verbatim;
   *  earlier history is replaced by summary. Only the latest record whose cut point is on the active
   *  branch takes effect. PC DB only (excluded from cross-platform export). */
  engineCompactions?: JsonValue[] | null;
  /** Conversation agent mode: plan = planning mode, build = build/execution mode (default). */
  agentMode?: "build" | "plan";
}

// ----- Workspace (agent mode) domain model -----

export type WorkspaceType = "managed" | "folder";

/** Approval level: read is always auto-approved; confirm_each = approve all write/edit/bash;
 *  balanced = auto-approve in-workspace writes, approve bash; full_access = auto-approve all
 *  (including skipping static dangerous-command blocks; size gate and reserved device names still apply).
 *  full_access is host compromise by design — UI requires an explicit confirm dialog before enabling. */
export type WorkspacePermissionPreset = "confirm_each" | "balanced" | "full_access";

/** Runtime health (computed, not persisted): missing = root directory gone (aligned with Android BROKEN). */
export type WorkspaceStatus = "ready" | "missing";

export type SandboxBackend = "local" | "wsl" | "docker";

export interface Workspace {
  id: string;
  name: string;
  type: WorkspaceType;
  /** Boundary root (absolute path). Managed workspaces resolve to dataDir/workspaces/<id>/files
   *  (stored as "" in DB so relocating dataDir self-heals); folder workspaces store the real path. */
  root: string;
  permissionPreset: WorkspacePermissionPreset;
  /** Trust gate timestamp. Managed workspaces are trusted on creation; null = not yet trusted for folder. */
  trustedAt: number | null;
  createAt: number;
  updateAt: number;
  lastAccessAt: number;
  sandboxBackend?: SandboxBackend;
  sandboxImage?: string | null;
}

export interface PcWorkspaceRow {
  id: string;
  name: string;
  type: string;
  root: string;
  permission_preset: string;
  trusted_at: number | null;
  create_at: number;
  update_at: number;
  last_access_at: number;
  sandbox_backend?: string | null;
  sandbox_image?: string | null;
}

export interface RequestLog {
  id: string;
  at: number;
  providerId: string;
  providerName: string;
  url: string;
  ok: boolean;
  status: number;
  error?: string;
  kind?: string;
  durationMs?: number;
  method?: string;
  requestHeaders?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
  toolName?: string;
}

// Persistent request stats accumulator decoupled from in-memory logs so cumulative metrics survive restarts.
export interface RequestStats {
  totalRequests: number;
  failedRequests: number;
  byProvider: Record<string, { ok: number; failed: number }>;
  byGroup: Record<string, { ok: number; failed: number }>;
}

export interface DailyStat {
  date: string;
  messages: number;
  conversations: number;
  characters: number;
}

export interface StoredFile {
  id: number;
  path: string;
  fileName: string;
  mime: string;
  size: number;
  /** 1-7: Only present in legacy backup zip metadata / migration window; omitted from runtime state
   *  (extracted text lives in regenerable files/<id>.extracted.txt sidecar cache). */
  extractedText?: string;
  /** Backup zip metadata only: actual filename under upload/ after deduplication, used on restore
   *  to link bytes back to the original id. Omitted from runtime state. */
  backupName?: string;
}

export interface GeneratedImage {
  id: string;
  prompt: string;
  fileId: number;
  url: string;
  fileName: string;
  mime: string;
  model: string;
  modelId: string;
  type: "image_generation" | "image_edit";
  sourceFileIds: number[];
  sourcePaths?: string;
  createdAt: number;
}

export interface State {
  settings: Settings;
  // DB-first: runtime conversation authority is SQLite + working set, not state. Only present when:
  // 1) preserving state.json data as retry source after failed migration; 2) staging backup import before DB finalize.
  conversations?: Conversation[];
  // B6-1a: Staging buffer for workspaces during backup import (dump format 2 pc_workspace rows),
  // deleted after transactional DB finalize.
  pcWorkspaces?: PcWorkspaceRow[];
  files: StoredFile[];
  generatedImages: GeneratedImage[];
  logs: RequestLog[];
  stats: RequestStats;
  // Since 1.3.2, memories are managed by memoryStore (memory/ dir) rather than state.json.
  // Kept optional only for normalizing legacy state.json / backup imports, then deleted after migration.
  memories?: AssistantMemory[];
  nextFileId: number;
  nextMemoryId?: number;
  nextGeneratedImageId: number;
  launchCount: number;
  // One-shot migration ledger: records applied migration ids so startup does not re-run them and
  // overwrite user adjustments (e.g. provider reordering). Treated as [] when absent.
  appliedMigrations?: string[];
}

export type SearchService = Record<string, JsonValue>;
export type SkillMetadata = {
  name: string;
  description: string;
  compatibility?: string;
  allowedTools: string[];
};

export type GithubRelease = {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  assets?: { name?: string; browser_download_url?: string; size?: number }[];
};

export interface MemoryEntry {
  id: number;
  content: string;
  createdAt: number;
  updatedAt: number;
  // Source tag (not cross-platform, dropped on export): "manual" if user-created/edited,
  // "ai" if model-proposed and confirmed verbatim.
  source: "manual" | "ai";
}

export interface GlobalMemoryFile {
  version: 1;
  nextMemoryId: number;
  memories: MemoryEntry[];
}

export interface AssistantMemoryGroup {
  assistantId: string;       // Authoritative key, immutable
  assistantName: string;     // Display snapshot refreshed from settings on save; falls back to "Unknown Assistant"
  memories: MemoryEntry[];
}

export interface AssistantMemoryFile {
  version: 1;
  assistants: AssistantMemoryGroup[];
}

// Enabled in phase 3; phase 1 reserves file structure and type definitions.
export interface PendingEntry {
  pendingId: string;
  conversationId: string;
  conversationTitle?: string;   // Source conversation title snapshot captured on enqueue for confirmation UI
  assistantId: string;
  assistantName: string;
  content: string;
  proposedAt: number;
  messageNodeId?: string;
}

export interface PendingMemoryFile {
  version: 1;
  pending: PendingEntry[];
}

export interface AddMemoryInput {
  scope: "global" | "assistant";
  assistantId?: string;       // Required when scope=assistant
  content: string;
  source?: "manual" | "ai";
  createdAt?: number;
  updatedAt?: number;
}

// Full memory SSE snapshot for frontend. globalEnabled/writeStrategy are duplicated from settings
// so the frontend avoids subscribing to an extra SSE stream.
export interface MemorySnapshot {
  globalEnabled: boolean;
  writeStrategy: WriteStrategy;
  globalMemories: MemoryEntry[];
  assistantMemories: AssistantMemoryGroup[];
  pending: PendingEntry[];
  pendingCount: number;
}

// ============================================================================
// Live conversation DB (SQLite, introduced in 1.2.6)
//
// Conversations live in rikka_hub.db using a PC superset of Android's node-level schema
// (pc_conversation / pc_message_node, adding system_prompt). DB-first: SQLite is the sole runtime
// authority; memory holds only active instances (conversations/working-set.ts):
//   - Streaming hot path: upserts only the growing pc_message_node row (dirty flag + 200ms throttle)
//     via SQLite WAL, avoiding full state.json rewrites.
//   - Non-streaming mutations (rename/edit/fork/import/stream end): full persistConversation reconcile.
//
// Distinct from insertConversationsIntoDb (Android-compatible backup DB). Backups are generated
// on demand from the live DB after flushing dirty state.
// ============================================================================

// Live DB row types (SELECT results). is_pinned is 0/1; empty system_prompt maps to null.
export interface PcConversationRow {
  id: string;
  assistant_id: string;
  title: string;
  system_prompt: string;
  suggestions: string;
  is_pinned: number;
  create_at: number;
  update_at: number;
  mode_injection_ids?: string;
  lorebook_ids?: string;
  workspace_id?: string | null;
  workspace_cwd?: string | null;
  engine_compactions?: string | null;
  agent_mode?: string | null;
}
export interface PcMessageNodeRow {
  id: string;
  node_index: number;
  messages: string;
  select_index: number;
}

export type GitHubSkillInfo = { owner: string; repo: string; branch: string; path: string };
export type GitHubSkillFile = { relativePath: string; downloadUrl: string };

export type ApiMessage = Record<string, any>;

export interface XmlToken {
  type: number;
  name?: string;
  attrs?: Record<string, string>;
  text?: string;
  depth: number;
}

// ── Font system ────────────────────────────────────────────────────────────
// Three tiers:
//   builtin — bundled with the app (fonts/ via Tauri resources, or rootDir/fonts/ in dev).
//   custom  — user-uploaded in pc-data/fonts/ (gitignored, preserved across updates).
//   system  — OS-installed fonts via `fc-list` (Linux) or PowerShell InstalledFontCollection (Windows),
//             falling back to COMMON_FONTS_FALLBACK.
// @font-face font-family names use the filename stem, avoiding binary name-table parsing and ensuring
// exact match with the leading CSS font-family entry.

export interface FontWeightFile {
  fileName: string;   // Font filename
  weight: number;     // CSS font-weight:100-900
  style: "normal" | "italic";
  format?: string;    // woff2/truetype/... (@font-face format() hint)
}
export interface FontEntry {
  id: string;        // Unique in catalog: `builtin:<family>` / `custom:<file>` / `system:<name>`
  label: string;     // Dropdown display label
  cssName: string;   // @font-face font-family name (builtin/custom), or system family name.
                     // Must match the leading entry of family so the browser matches @font-face.
  family: string;    // Full CSS font-family value (with fallbacks) injected into CSS variables by root.tsx
  source: "builtin" | "custom" | "system";
  // A font family consists of one or more files. Multi-weight fonts (e.g. HarmonyOS Sans 6 weights)
  // share one cssName with per-file font-weight declarations so <b>/700 picks the real Bold file.
  weights: FontWeightFile[];
}

// Optional builtin manifest: fonts/manifest.json.
// Two formats:
//   1) Single-file entry (legacy): "<file>": { label?, family? }
//   2) Multi-weight family: "<id>": { label, family, weights:[{file,weight,style?}] }
//      Each file in weights must exist under fonts/; family is the shared @font-face name.
export type ManifestWeight = { file: string; weight: number; style?: "normal" | "italic" };
export interface ManifestEntry {
  label?: string;
  family?: string;
  weights?: ManifestWeight[];
}
export type BuiltinManifest = Record<string, ManifestEntry>;

export type StreamHooks = {
  message?: Message;
  conversation?: Conversation;
  node?: MessageNode;
};

// Per-round Claude SSE reader. Returns the assistant content blocks captured during the stream
// plus stop_reason + usage. Text/thinking/input_json deltas are emitted to the live UI as they
// arrive. This is the building block of streamClaudeChatWithTools — we drive a tool loop on top
// where the outer code dispatches tools and re-streams.
export type ClaudeStreamRoundResult = {
  blocks: Array<Record<string, any>>;
  textOut: string;
  thinkingOut: string;
  stopReason: string | null;
  usage: Message["usage"] | undefined;
  raw: string;
};

// ===== Google / Gemini streaming + tool loop =====
// Mirrors Android GoogleProvider.streamText: reads SSE from streamGenerateContent?alt=sse,
// parses candidates[].content.parts into thought(reasoning) / text / inlineData / functionCall,
// pushes deltas to live UI, and returns the aggregated round result.
export type GoogleStreamRoundResult = {
  textOut: string;
  thinkingOut: string;
  functionCalls: Array<{ id: string; name: string; args: Record<string, JsonValue>; thoughtSignature?: string }>;
  modelParts: Record<string, JsonValue>[];
  usage: Message["usage"] | undefined;
  raw: string;
};

export interface AuxiliaryTextOptions {
  maxTokens?: number | null;
  temperature?: number | null;
  topP?: number | null;
  reasoningLevel?: string | null;
  customBody?: Record<string, any>;
  stream?: boolean;
  onDelta?: (text: string) => void;
  /** Abort signal (for cancellable auxiliary calls like compaction): immediately aborts the underlying request. */
  signal?: AbortSignal;
  /** Conversation identity: callers with conversation context pass the real conversationId;
   *  falls back to a random UUID when absent (OpenCode Zen rejects requests without a session header). */
  conversationId?: string;
}

export interface AsrRealtimeSession {
  provider: AsrProvider;
  client: any;
  upstream: WebSocket | null;
  completedTranscripts: string[];
  partialTranscripts: Map<string, string>;
  lastText: string;
  pendingFrames: ArrayBuffer[];
  opened: boolean;
  finished: boolean;
  startedAt: number;
  volcSequence: number;
  /** Voice mode debounce: last utterance text emitted with turn_end. Volcengine repeats definite=true
   *  with cumulative full-text, so emit turn_end only when the text advances. */
  lastTurnEndText: string;
}