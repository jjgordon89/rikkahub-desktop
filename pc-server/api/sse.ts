// api/sse.ts — SSE infrastructure (client sets, event frames, 33ms coalesced broadcasts)
// Rule: SSE push only; no persistence or conversation mutations.
// generating Map is imported from conversations/generation-state.

import type { EngineStatus, StreamHooksWithSink } from "../inference-engine/events";
import { initWorkingSetSseGuard, markConversationRowDirty, markMessageNodeDirty, scheduleThrottledConvFlush } from "../conversations";
import { initAppErrorBroadcast } from "../observability/app-errors";
import { initProviderAuthBroadcast } from "../model-providers/auth";
import type { Conversation, ConversationListInvalidateEventDto, ConversationNodeUpdateEventDto, ConversationSnapshotEventDto, ConversationTextDeltaEventDto, EngineStatusEventDto, JsonValue, MessageNode } from "../foundation/types";
import { diffFingerprints, fingerprintNode, type NodeBroadcastFingerprint } from "./node-delta";
import { conversationNegotiationToken } from "./snapshot-negotiation";
import { stripAuthSecrets } from "./auth";
import { nodeStamp, toSnapshotConversationDto } from "./snapshot-window";
import { state } from "../persistence/json-store";
import { sseHeaders } from "./request";
import { toMessageNodeDtos } from "../conversations";
import { memoryStore } from "../memory/index";
import { generating } from "../conversations/generation-state";

// Streaming clients receive a node_update per chunk. Since each update carries the full growing
// MessageNode (cumulative text), naive per-chunk broadcasts turn into O(N^2) bytes over SSE and
// browsers fall behind — the user sees "stuck then dump" instead of smooth streaming, and the stop
// button feels laggy because old events keep flushing. We coalesce broadcasts to ~30 fps while
// always flushing the final state at end-of-generation.
const STREAM_BROADCAST_INTERVAL_MS = 33;
const pendingBroadcasts = new Map<string, { conversation: Conversation; node: MessageNode; timer: ReturnType<typeof setTimeout> | null; lastFlush: number }>();
function flushNodeBroadcast(key: string) {
  const entry = pendingBroadcasts.get(key);
  if (!entry) return;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.lastFlush = Date.now();
  broadcastNodeStreamFrame(entry.conversation, entry.node);
}
export function scheduleNodeBroadcast(conversation: Conversation, node: MessageNode) {
  const key = `${conversation.id}::${node.id}`;
  const now = Date.now();
  const existing = pendingBroadcasts.get(key);
  if (!existing) {
    pendingBroadcasts.set(key, { conversation, node, timer: null, lastFlush: now });
    broadcastNodeUpdateNow(conversation, node);
    return;
  }
  // Always keep the freshest references — the node object identity can stay but the parts mutate.
  existing.conversation = conversation;
  existing.node = node;
  const elapsed = now - existing.lastFlush;
  if (elapsed >= STREAM_BROADCAST_INTERVAL_MS) {
    flushNodeBroadcast(key);
    return;
  }
  if (existing.timer) return;
  existing.timer = setTimeout(() => flushNodeBroadcast(key), STREAM_BROADCAST_INTERVAL_MS - elapsed);
}
function clearNodeBroadcast(conversation: Conversation, node: MessageNode) {
  const key = `${conversation.id}::${node.id}`;
  const entry = pendingBroadcasts.get(key);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  pendingBroadcasts.delete(key);
}

/** R2-4+R2-6: SSE cleanup on conversation deletion.
 *  1. Close open detail streams (heartbeat self-cleans on next enqueue).
 *  2. Clear pending node broadcasts prefixed with `convId::` so stale frames aren't emitted. */
export function dropConversationSse(conversationId: string): void {
  const clients = conversationClients.get(conversationId);
  if (clients) {
    conversationClients.delete(conversationId);
    for (const client of clients) {
      try { client.close(); } catch { /* dead connection */ }
    }
  }
  const prefix = `${conversationId}::`;
  for (const [key, entry] of pendingBroadcasts) {
    if (key.startsWith(prefix)) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingBroadcasts.delete(key);
    }
  }
}

/** R2-4: paired with clearWorkingSet on import — clear all pending broadcasts referencing old instances. */
export function clearAllPendingBroadcasts(): void {
  for (const entry of pendingBroadcasts.values()) {
    if (entry.timer) clearTimeout(entry.timer);
  }
  pendingBroadcasts.clear();
}

// ===== Connection budget rule (1.5.0) =====
// WebView2 allows only 6 concurrent HTTP/1.1 connections per origin. App-level domains
// (settings/memory/app_error/invalidate) are multiplexed onto a single /api/events stream,
// keeping persistent connections fixed at 2 (events + active conversation stream).
// Rule: all new server pushes must use /api/events; do not add new persistent SSE endpoints.
export const appClients = new Set<ReadableStreamDefaultController<Uint8Array>>();
export const conversationClients = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();

// 0-3: callbacks wired explicitly by bootstrap() to avoid circular imports:
// - working set retention predicate (keep conversations with open SSE streams)
// - error center broadcast sink
export function initSseWiring(): void {
  initWorkingSetSseGuard((convId) => (conversationClients.get(convId)?.size ?? 0) > 0);
  initAppErrorBroadcast((entry) => {
    broadcastTo(appClients, sseFrame("app_error", { type: "app_error", error: entry }));
  });
  // Subscription provider auth progress (§4.3): select_method/waiting_browser/
  // waiting_device_code/exchanging/success/error/cancelled.
  initProviderAuthBroadcast((event) => {
    broadcastTo(appClients, sseFrame("provider_auth", event));
  });
}
const encoder = new TextEncoder();

export function sseFrame(event: string, data: JsonValue | object) {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Audit 4-1 (P1): safely enqueue to each client, catching closed controllers and removing them.
 *  4-6: slow-client backpressure cap — close connections whose desiredSize drops below -256;
 *  clients self-heal on reconnect via snapshot/invalidate. */
const MAX_SSE_BACKLOG_FRAMES = 256;

function broadcastTo(
  clients: Set<ReadableStreamDefaultController<Uint8Array>> | undefined,
  frame: Uint8Array,
): void {
  if (!clients) return;
  for (const client of clients) {
    try {
      if ((client.desiredSize ?? 0) <= -MAX_SSE_BACKLOG_FRAMES) {
        clients.delete(client); // Safe to delete during Set iteration
        try { client.close(); } catch { /* already closed */ }
        continue;
      }
      client.enqueue(frame);
    } catch {
      clients.delete(client);
    }
  }
}

export function openSse(
  initial: () => Array<[string, JsonValue | object]>,
  register: (controller: ReadableStreamDefaultController<Uint8Array>) => () => void,
) {
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      cleanup = register(controller);
      for (const [event, payload] of initial()) {
        controller.enqueue(sseFrame(event, payload));
      }
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": heartbeat\n\n"));
        } catch {
          clearInterval(heartbeat);
        }
      }, 15000);
      cleanup = ((old) => () => {
        clearInterval(heartbeat);
        old();
      })(cleanup);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, { headers: sseHeaders() });
}

export function broadcastSettings() {
  // Strip sensitive auth fields (webPasswordHash); same sanitization as settings GET.
  broadcastTo(appClients, sseFrame("settings", stripAuthSecrets(state.settings)));
}

// memory event (1.3.2): pushes MemorySnapshot separately from settings (§10.3).
export function broadcastMemoryUpdate() {
  broadcastTo(appClients, sseFrame("memory", memoryStore.getSnapshot()));
}

// mcp_health event (7.2): pushes McpHealthSnapshot separately from settings (injected via initSseWiring).
let mcpHealthSnapshotProvider: () => JsonValue = () => ({});
export function initMcpHealthBroadcast(provider: () => JsonValue): void {
  mcpHealthSnapshotProvider = provider;
}
export function broadcastMcpHealth() {
  broadcastTo(appClients, sseFrame("mcp_health", mcpHealthSnapshotProvider()));
}
export function mcpHealthSnapshotFrame(): [string, JsonValue | object] {
  return ["mcp_health", mcpHealthSnapshotProvider()];
}

export function broadcastList() {
  const payload: ConversationListInvalidateEventDto = { type: "invalidate", assistantId: state.settings.assistantId, timestamp: Date.now() };
  broadcastTo(appClients, sseFrame("invalidate", payload));
}

export function broadcastConversation(conversation: Conversation, event = "snapshot") {
  const payload: ConversationSnapshotEventDto = {
    type: "snapshot",
    seq: Date.now(),
    // I-2 (Topic 2): windowed snapshot broadcast for large conversations; see snapshot-window.ts
    conversation: toSnapshotConversationDto(conversation, generating.has(conversation.id)),
    serverTime: Date.now(),
    negotiationToken: conversationNegotiationToken(conversation),
  };
  broadcastTo(conversationClients.get(conversation.id), sseFrame(event, payload));
  broadcastList();
}

// P5 (pi engine): transient per-conversation engine status (compacting/retrying) pushed to SSE.
// Not persisted; resets on SSE reconnect.
export function broadcastEngineStatus(conversationId: string, status: EngineStatus) {
  const payload: EngineStatusEventDto = status; // Compile-time contract: EngineStatus == wire DTO
  broadcastTo(conversationClients.get(conversationId), sseFrame("engine-status", payload));
}

// ===== H-b (Topic 2): streaming delta frames =====
// Last-broadcast fingerprint (conv::node -> fingerprint) to decide text_delta vs node_update keyframe.
// Bounded map evicts oldest entries (falling back to a keyframe on eviction).
const MAX_NODE_FINGERPRINTS = 64;
const lastBroadcastFingerprints = new Map<string, NodeBroadcastFingerprint>();

function rememberFingerprint(key: string, fp: NodeBroadcastFingerprint | null) {
  lastBroadcastFingerprints.delete(key);
  if (!fp) return;
  if (lastBroadcastFingerprints.size >= MAX_NODE_FINGERPRINTS) {
    const oldest = lastBroadcastFingerprints.keys().next().value;
    if (typeof oldest === "string") lastBroadcastFingerprints.delete(oldest);
  }
  lastBroadcastFingerprints.set(key, fp);
}

/** Streaming hot path (33ms flush): emit text_delta when possible, else full keyframe. */
function broadcastNodeStreamFrame(conversation: Conversation, node: MessageNode) {
  const key = conversation.id + "::" + node.id;
  const prev = lastBroadcastFingerprints.get(key);
  const cur = fingerprintNode(node);
  if (prev && cur) {
    const deltas = diffFingerprints(prev, cur);
    if (deltas) {
      rememberFingerprint(key, cur);
      if (deltas.length === 0) return; // Identical to last broadcast: skip empty frame
      const payload: ConversationTextDeltaEventDto = {
        type: "text_delta",
        seq: Date.now(),
        serverTime: Date.now(),
        conversationId: conversation.id,
        nodeId: node.id,
        messageId: cur.messageId,
        deltas,
        updateAt: conversation.updateAt,
        isGenerating: generating.has(conversation.id),
      };
      broadcastTo(conversationClients.get(conversation.id), sseFrame("text_delta", payload));
      return;
    }
  }
  broadcastNodeUpdateNow(conversation, node);
}

function broadcastNodeUpdateNow(conversation: Conversation, node: MessageNode) {
  // Keyframe sets the new baseline for subsequent deltas.
  rememberFingerprint(conversation.id + "::" + node.id, fingerprintNode(node));
  const payload: ConversationNodeUpdateEventDto = {
    type: "node_update",
    seq: Date.now(),
    serverTime: Date.now(),
    conversationId: conversation.id,
    nodeId: node.id,
    nodeIndex: conversation.messages.findIndex((item) => item.id === node.id),
    node: toMessageNodeDtos([node])[0]!,
    stamp: nodeStamp(node),
    updateAt: conversation.updateAt,
    isGenerating: generating.has(conversation.id),
  };
  broadcastTo(conversationClients.get(conversation.id), sseFrame("node_update", payload));
  // NOTE: deliberately NOT calling broadcastList() here. This used to fire on every chunk
  // during streaming (~30 times/sec via scheduleNodeBroadcast), which made the conversation
  // list SSE issue an `invalidate` event 30x/sec, which made the frontend re-fetch
  // `/api/conversations/p?offset=0&limit=30` 30x/sec. With Chrome's 6-connection-per-host
  // limit, that storm was rapidly exhausting the frontend's HTTP connection pool, queuing
  // any other request (including the conversation-detail GET) past ky's 30s timeout. That
  // matches the user-reported "even fresh conversations stall" + "list also times out"
  // pattern that the saveState-blocking fix alone couldn't explain.
  //
  // The conversation list only needs to refresh when the metadata it actually displays
  // changes (title, isPinned, isGenerating-state-transition, last-message-preview). Per-
  // chunk content updates don't change any of those. We now call broadcastList() at
  // generation start/end (conversations/orchestrator.ts, via broadcastList /
  // broadcastConversation) and on explicit mutations (rename, pin, delete) — not on
  // every streamed chunk.
}

// Non-streaming call sites (final flush, tool approval, etc.) flush immediately so callers see
// the authoritative state without delay. Streaming hot paths go through scheduleNodeBroadcast.
export function broadcastNodeUpdate(conversation: Conversation, node: MessageNode) {
  clearNodeBroadcast(conversation, node);
  broadcastNodeUpdateNow(conversation, node);
}

export function touchStream(hooks?: StreamHooksWithSink) {
  if (!hooks?.conversation || !hooks.node) return;
  // In event-stream mode, the orchestrator handles side effects (updateAt, dirty flags, SSE, persistence).
  if (hooks.sink) return;
  hooks.conversation.updateAt = Date.now();
  // 1.2.6: incremental live DB write — mark conversation row + node dirty for 200ms coalesced upsert;
  // full reconcile runs on stream complete/abort.
  markConversationRowDirty(hooks.conversation.id);
  markMessageNodeDirty(hooks.conversation.id, hooks.node.id);
  scheduleThrottledConvFlush();
  scheduleNodeBroadcast(hooks.conversation, hooks.node);
}

/** Extract conversation context from StreamHooks for save_memory pending provenance.
 *  Returns undefined when hooks are absent; snapshots title at enqueue time. */
