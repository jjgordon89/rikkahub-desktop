// foundation/types/dto.ts — Single source of truth for wire contract DTOs (FE-P1-2 batch 2).
// Derived from domain models via Omit/intersection; only Message.annotations/usage are narrowed here.
// Frontend web-ui/app/types/dto.ts only re-exports types; adding/removing fields is a frozen contract change.

import type { Conversation, Message, MessageNode } from "./index";

// ── Message-level wire detail types ────────────────────────────────

/** url_citation annotation produced by search tools (filtered in search/index.ts). */
export type UrlCitationAnnotation = {
  type: "url_citation";
  title: string;
  url: string;
};

/** R7-2: structured model failure marker attached by orchestrator catch, driving the frontend error banner. */
export type ModelCallErrorAnnotation = {
  type: "model_call_error";
  message: string;
};

/** Compaction divider marker attached to the latest message upon compaction.
 *  PC-only annotation, filtered out on Android export (backup/export.ts PC_ONLY_ANNOTATION_TYPES). */
export type CompactionBoundaryAnnotation = {
  type: "compaction_boundary";
};

/** Discriminated union of message annotations (aligned with Android UIMessageAnnotation). */
export type UIMessageAnnotation = UrlCitationAnnotation | ModelCallErrorAnnotation | CompactionBoundaryAnnotation;

/** Topic 3 batch 4: runtime registry of PC annotation discriminants. Adding a UIMessageAnnotation
 *  member without registering it fails compilation; android-contract-sync.test.ts enforces Android compat. */
export const PC_MESSAGE_ANNOTATION_TYPES = ["url_citation", "model_call_error", "compaction_boundary"] as const;
type AssertTrue<T extends true> = T;
type MutuallyEqual<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export type _AnnotationRegistryComplete = AssertTrue<
  MutuallyEqual<(typeof PC_MESSAGE_ANNOTATION_TYPES)[number], UIMessageAnnotation["type"]>
>;

/** Normalized token usage across all three inference-engine providers. */
export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  /** true = locally estimated from character count when provider omits usage; excluded from hit-rate and context bar. */
  estimated?: boolean;
  /** Model max context window (from models.dev); null = unknown, undefined = not backfilled yet. */
  contextLimit?: number | null;
  /** Pure generation duration in ms (excludes tool execution and approval wait); used for token/s calculation. */
  generationMs?: number;
};

// ── Conversation / Message DTOs ────────────────────────────────────

/** Wire Message shape: domain Message with narrowed annotations/usage. */
export type MessageDto = Omit<Message, "annotations" | "usage"> & {
  annotations: UIMessageAnnotation[];
  usage: TokenUsage | null;
};

export type MessageNodeDto = Omit<MessageNode, "messages"> & {
  messages: MessageDto[];
};

/** Wire snapshot item for the pending message queue (preview/hasAttachments derived on backend). */
export type MessageQueueItemDto = {
  id: string;
  preview: string;
  hasAttachments: boolean;
  createdAt: number;
};

/** In-memory wire snapshot of the pending message queue (null when empty).
 *  held: pause reason — failed (auto-paused on error), interrupted (user stopped), or null (active). */
export type MessageQueueSnapshotDto = {
  items: MessageQueueItemDto[];
  held: "failed" | "interrupted" | null;
} | null;

/** Conversation detail: GET conversations/:id response and SSE snapshot payload.
 *  I-2 windowing: may carry only recent nodes starting at nodesOffset, with nodeStamps covering all nodes
 *  for verifiable prefix merge on the client (see api/snapshot-window.ts). */
export type ConversationDto = Omit<Conversation, "messages"> & {
  messages: MessageNodeDto[];
  isGenerating: boolean;
  nodesOffset?: number;
  nodeStamps?: string[];
  /** Transient in-memory snapshot of the pending message queue (null when empty). */
  messageQueue?: MessageQueueSnapshotDto;
};

/** GET conversations/:id/nodes response: upward pagination slice for windowed snapshots (Topic 2 I-2). */
export type ConversationNodesPageDto = {
  nodes: MessageNodeDto[];
  stamps: string[];
  offset: number;
  updateAt: number;
};

/** Conversation list item returned by conversations and conversations/paged (toListDto). */
export type ConversationListDto = {
  id: string;
  assistantId: string;
  title: string;
  isPinned: boolean;
  createAt: number;
  updateAt: number;
  isGenerating: boolean;
  /** Workspace ownership (agent mode): null = chat mode. */
  workspaceId: string | null;
  /** Agent mode: plan | build */
  agentMode?: "build" | "plan";
};

/** Workspace item for workspaces routes; status is computed at runtime (missing = root dir missing). */
export type WorkspaceDto = {
  id: string;
  name: string;
  type: "managed" | "folder";
  root: string;
  permissionPreset: "confirm_each" | "balanced" | "full_access";
  trustedAt: number | null;
  createAt: number;
  updateAt: number;
  lastAccessAt: number;
  status: "ready" | "missing";
  sandboxBackend?: "local" | "wsl" | "docker";
  sandboxImage?: string | null;
};

/** Wrapper for conversations/paged response. */
export type PagedResult<T> = {
  items: T[];
  nextOffset?: number | null;
  hasMore: boolean;
};

/** Item for conversations/search response (FTS hit; snippet wraps matches in []). */
export type MessageSearchResultDto = {
  nodeId: string;
  messageId: string;
  conversationId: string;
  title: string;
  updateAt: number;
  snippet: string;
};

// ── File upload DTOs ───────────────────────────────────────────────

/** Document text extraction status (Topic 4): pending, done, empty, failed, or none.
 *  done/total report PDF page progress (null for other formats). */
export type ExtractionStatusDto = {
  status: "pending" | "done" | "empty" | "failed" | "none";
  done: number | null;
  total: number | null;
};

/** Item for files/upload response. Extraction runs in background; poll files/:id/extraction for progress. */
export type UploadedFileDto = {
  id: number;
  url: string;
  fileName: string;
  mime: string;
  size: number;
  /** Initial extraction status: "pending" for extractable documents, "none" otherwise. */
  extraction: ExtractionStatusDto["status"];
};

export type UploadFilesResponseDto = {
  files: UploadedFileDto[];
};

// ── App error channel (P2-1) ───────────────────────────────────────

/** Severity: error (toast), warn (visible degradation), info (error center only). */
export type AppErrorSeverity = "info" | "warn" | "error";

/** Error domain (determines attribution copy and error center grouping). */
export type AppErrorDomain =
  | "provider"
  | "persistence"
  | "backup"
  | "network"
  | "tool"
  | "workspace"
  | "pi-engine"
  | "media"
  | "update"
  | "internal";

/** App-level error entry for errors/recent and errors/stream SSE. */
export type AppErrorDto = {
  id: string;
  /** Timestamp of latest occurrence (updated on storm deduplication). */
  at: number;
  /** Merged occurrence count within a 30s window for identical errors. */
  count: number;
  severity: AppErrorSeverity;
  domain: AppErrorDomain;
  /** Raw message: console mirror and fallback when i18n key is missing. */
  message: string;
  /** i18n key (settings:app_errors.codes.<code>) rendered by frontend in active locale. */
  code?: string;
  /** i18n interpolation parameters. */
  params?: Record<string, string | number>;
  detail?: string;
};

/** errors/stream SSE: initial snapshot (stored without toasting). */
export type AppErrorSnapshotEventDto = {
  type: "snapshot";
  errors: AppErrorDto[];
};

/** errors/stream SSE: incremental entry (routed to toast by severity). */
export type AppErrorPushEventDto = {
  type: "app_error";
  error: AppErrorDto;
};

// ── MCP connection health (7.2) ────────────────────────────────────

/** MCP failure classification (aligned with tools/mcp-health.ts McpFailureKind). */
export type McpFailureKindDto =
  | "network_transient"
  | "auth_expired"
  | "server_unavailable"
  | "config_error"
  | "unknown";

/** Health snapshot for a single MCP server. */
export type McpHealthEntryDto =
  | { status: "ready" }
  | { status: "reconnecting"; attempt: number; maxAttempts: number }
  | {
      status: "failed";
      kind: McpFailureKindDto;
      retryable: boolean;
      message: string;
      consecutiveFailures: number;
      checkedAt: number;
    };

/** mcp_health payload: serverId -> health item (only enabled servers selected by an assistant). */
export type McpHealthSnapshotDto = Record<string, McpHealthEntryDto>;

// ── SSE event payloads ─────────────────────────────────────────────

/** Conversation list SSE: invalidate event (triggers list refetch). */
export type ConversationListInvalidateEventDto = {
  type: "invalidate";
  assistantId: string;
  timestamp: number;
};

/** Conversation detail SSE: full snapshot event. */
export type ConversationSnapshotEventDto = {
  type: "snapshot";
  seq: number;
  conversation: ConversationDto;
  serverTime: number;
  /** Snapshot negotiation token (Topic 2 I-1): echoed via ?token= on reconnect. */
  negotiationToken: string;
};

/** Conversation detail SSE: lightweight first frame on token match (Topic 2 I-1), skipping full snapshot. */
export type ConversationSnapshotMetaEventDto = {
  type: "snapshot_meta";
  seq: number;
  conversationId: string;
  updateAt: number;
  isGenerating: boolean;
  negotiationToken: string;
  serverTime: number;
};

/** Conversation detail SSE: single-node update event during streaming. */
export type ConversationNodeUpdateEventDto = {
  type: "node_update";
  seq: number;
  conversationId: string;
  nodeId: string;
  nodeIndex: number;
  node: MessageNodeDto;
  /** Content stamp for this node (I-2), synced into client nodeStamps. */
  stamp: string;
  updateAt: number;
  isGenerating: boolean;
  serverTime: number;
};

/** Conversation detail SSE: streaming plain-text delta frame (Topic 2 H-b).
 *  Emitted only for append-only text/reasoning growth; structural changes use full node_update.
 *  Client validates local length against [baseLen, baseLen + text.length] and resubscribes on mismatch. */
export type ConversationTextDeltaEventDto = {
  type: "text_delta";
  seq: number;
  conversationId: string;
  nodeId: string;
  /** Target message id within the node. */
  messageId: string;
  deltas: Array<{ partIndex: number; baseLen: number; text: string }>;
  updateAt: number;
  isGenerating: boolean;
  serverTime: number;
};

/** Conversation detail SSE: error event. */
export type ConversationErrorEventDto = {
  type: "error";
  message: string;
};

/** Conversation detail SSE: transient engine status (event: engine-status, P5).
 *  Cleared when busy:false; isomorphic with inference-engine/events.ts EngineStatus. */
export type EngineStatusEventDto =
  | { busy: false }
  | {
      busy: true;
      /** awaiting_approval (Domain 4-1): active while tool approval is pending. */
      phase: "compacting" | "retrying" | "awaiting_approval";
      /** compacting: manual/threshold/overflow; absent for retrying. */
      reason?: string;
      /** retrying: current attempt / max attempts. */
      attempt?: number;
      maxAttempts?: number;
      /** compacting (UI history compaction): chunk progress rendered as "(current/total)". */
      progress?: { current: number; total: number };
      /** Server-authoritative start timestamp (epoch ms) for elapsed timer continuity across reconnects. */
      startedAt?: number;
      /** awaiting_approval: pending tool call id, name, and summary for notifications. */
      toolCallId?: string;
      toolName?: string;
      summary?: string;
    };
