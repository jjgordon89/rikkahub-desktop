// ===== Conversation detail subscription lifecycle (imperative companion to conversation-store) =====
//
// Reference-counted per-conversation SSE subscriptions: 0->1 opens the stream, 1->0 closes it
// (with a 50ms micro-delay to absorb StrictMode double-mount acquire->release->acquire without
// churn). Split panes viewing the same conversation share one stream. Transport is isolated
// behind acquire/release so switching to a multiplexed channel later only touches this module.
//
// Metadata bridge: after snapshot/delta/poll commits, broadcast a summary to listeners
// (conversation list) only when list-visible fields (title/isPinned/isGenerating) change.
// Pure content deltas (33ms streaming chunks) no longer hit the sidebar, dropping list
// rebuilds from 30Hz to start/end/title updates while carrying latest createAt/updateAt.
//
// SSE message and error semantics are preserved from the original useConversationDetail.
import * as React from "react";

import { toast } from "sonner";

import i18n from "~/i18n";
import api, { ApiError, sse } from "~/services/api";
import { useAppStore } from "~/stores/app-store";
import {
  applyConversationNodesPage,
  applyConversationNodesRangeReplace,
  applyConversationNodeUpdate,
  applyConversationSnapshot,
  applyConversationSnapshotMeta,
  applyConversationTextDelta,
  applyPolledConversationSnapshot,
  releaseConversationEntry,
  retainConversationEntry,
  setConversationEngineStatus,
  setConversationError,
  setConversationSubscribing,
  useConversationStore,
} from "~/stores/conversation-store";
import type {
  ConversationDto,
  ConversationErrorEventDto,
  ConversationNodesPageDto,
  ConversationNodeUpdateEventDto,
  ConversationSnapshotEventDto,
  ConversationSnapshotMetaEventDto,
  ConversationTextDeltaEventDto,
  EngineStatusEventDto,
} from "~/types";

export type ConversationStreamEvent =
  | ConversationSnapshotEventDto
  | ConversationSnapshotMetaEventDto
  | ConversationNodeUpdateEventDto
  | ConversationTextDeltaEventDto
  | ConversationErrorEventDto;

export interface ConversationSummaryUpdate {
  id: string;
  title: string;
  isPinned: boolean;
  createAt: number;
  updateAt: number;
  isGenerating: boolean;
}

export function toConversationSummaryUpdate(
  conversation: ConversationDto,
): ConversationSummaryUpdate {
  return {
    id: conversation.id,
    title: conversation.title,
    isPinned: conversation.isPinned,
    createAt: conversation.createAt,
    updateAt: conversation.updateAt,
    isGenerating: conversation.isGenerating,
  };
}

/**
 * Metadata bridge broadcast gate: checks only list-visible fields. Pure content deltas
 * (messages/updateAt only) return false so list order does not jitter during streaming;
 * updated timestamps ride along on the next real broadcast (e.g. isGenerating transition).
 * Title streaming updates still pass through.
 */
export function shouldBroadcastConversationSummary(
  prev: ConversationDto | null,
  next: ConversationDto,
): boolean {
  if (!prev) return true;
  if (prev === next) return false;
  return (
    prev.title !== next.title ||
    prev.isPinned !== next.isPinned ||
    prev.isGenerating !== next.isGenerating
  );
}

const summaryListeners = new Set<(update: ConversationSummaryUpdate) => void>();

/** Register a conversation summary listener (matches services/app-events.ts listener set pattern). */
export function onConversationSummaryChange(
  listener: (update: ConversationSummaryUpdate) => void,
): () => void {
  summaryListeners.add(listener);
  return () => {
    summaryListeners.delete(listener);
  };
}

function emitSummaryChange(update: ConversationSummaryUpdate): void {
  for (const listener of summaryListeners) {
    // Fault isolation: one throwing listener must not break stream processing.
    try {
      listener(update);
    } catch (error) {
      console.error("Conversation summary listener error:", error);
    }
  }
}

function getDetail(id: string): ConversationDto | null {
  return useConversationStore.getState().entries[id]?.detail ?? null;
}

/** Wrap a write: diff list-visible fields before/after, broadcast only if gated, and return the result. */
function withSummaryBridge<T>(id: string, write: () => T): T {
  const prev = getDetail(id);
  const result = write();
  const next = getDetail(id);
  if (next && shouldBroadcastConversationSummary(prev, next)) {
    emitSummaryChange(toConversationSummaryUpdate(next));
  }
  return result;
}

interface StreamRecord {
  refCount: number;
  /** Active connection; restarts swap in a new AbortController so stale callbacks are dropped by identity. */
  controller: AbortController | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  /** Attention pacing: buffered streaming deltas when no viewer is pinned to bottom (see comment below). */
  pendingDeltas: ConversationTextDeltaEventDto[];
  deltaFlushTimer: ReturnType<typeof setTimeout> | null;
}

const records = new Map<string, StreamRecord>();

// ===== Attention pacing for streaming deltas =====
// Applying 33ms text_delta frames synchronously causes large growing blocks (e.g. tables)
// to re-render and reflow at 30Hz, dropping scroll fps when the user scrolls away.
// Only the active conversation pinned at the bottom receives per-frame updates; scrolled-away
// or background streams batch deltas over 250ms so React coalesces state updates.
// Correctness: flush buffered deltas before node_update or poll snapshots to preserve order;
// discard buffer on full snapshot, restart, or close.
const UNFOCUSED_DELTA_FLUSH_MS = 250;
let attentionConversationId: string | null = null;

/** Report which conversation is currently pinned at bottom (null = none). Immediately flushes buffered deltas on return. */
export function setConversationStreamAttention(id: string | null): void {
  attentionConversationId = id;
  if (!id) return;
  const record = records.get(id);
  if (record) flushPendingDeltas(id, record);
}

function clearPendingDeltas(record: StreamRecord): void {
  record.pendingDeltas.length = 0;
  if (record.deltaFlushTimer !== null) {
    clearTimeout(record.deltaFlushTimer);
    record.deltaFlushTimer = null;
  }
}

/** Flush buffered deltas in order; restart the stream on divergence or missing snapshot. */
function flushPendingDeltas(id: string, record: StreamRecord): void {
  if (record.deltaFlushTimer !== null) {
    clearTimeout(record.deltaFlushTimer);
    record.deltaFlushTimer = null;
  }
  if (record.pendingDeltas.length === 0) return;
  const batch = record.pendingDeltas.splice(0);
  for (const frame of batch) {
    const outcome = withSummaryBridge(id, () => applyConversationTextDelta(frame));
    if (outcome === "no_detail" || outcome === "resync") {
      queueMicrotask(() => {
        if (records.get(id) === record) restartStream(id, record);
      });
      return;
    }
  }
  syncPolling(id, record);
}

// Snapshot negotiation: pair the opaque token from a snapshot frame with its updateAt.
// On reconnect, send the token only if the cached detail's updateAt still matches (no
// intervening deltas). A server hit returns a lightweight snapshot_meta instead of a full
// payload. Forced refresh and divergence resync always skip negotiation.
const MAX_NEGOTIATION_TOKENS = 64;
const negotiationTokens = new Map<string, { updateAt: number; token: string }>();

function rememberNegotiationToken(id: string, updateAt: number, token: string): void {
  negotiationTokens.delete(id);
  if (negotiationTokens.size >= MAX_NEGOTIATION_TOKENS) {
    const oldest = negotiationTokens.keys().next().value;
    if (typeof oldest === "string") negotiationTokens.delete(oldest);
  }
  negotiationTokens.set(id, { updateAt, token });
}

function negotiationTokenFor(id: string): string | null {
  const pair = negotiationTokens.get(id);
  const detail = getDetail(id);
  if (!pair || !detail || detail.updateAt !== pair.updateAt) return null;
  return pair.token;
}

const RELEASE_GRACE_MS = 50;
// SSE is the primary path; 10s polling is a dropped-frame fallback (monotonic guard prevents
// stale snapshots from overwriting newer SSE frames while keeping deserialization overhead low).
const GENERATING_POLL_INTERVAL_MS = 10_000;

// Test injection seam: defaults to real sse/api; unit tests inject scripted transports without global mocks.
const defaultFetchSnapshot = (id: string): Promise<ConversationDto> =>
  api.get<ConversationDto>(`conversations/${id}`);
const defaultFetchNodesPage = (id: string, before: number, beforeId: string, limit?: number): Promise<ConversationNodesPageDto> =>
  api.get<ConversationNodesPageDto>(`conversations/${id}/nodes`, {
    searchParams: limit ? { before, beforeId, limit } : { before, beforeId },
  });
let transport: typeof sse = sse;
let fetchConversationSnapshot = defaultFetchSnapshot;
let fetchConversationNodesPage = defaultFetchNodesPage;

/** Start 10s fallback polling while streaming; stops when isGenerating ends or stream closes (idempotent). */
function syncPolling(id: string, record: StreamRecord): void {
  const generating = record.controller !== null && getDetail(id)?.isGenerating === true;
  if (generating && record.pollTimer === null) {
    record.pollTimer = setInterval(() => {
      void fetchConversationSnapshot(id)
        .then((data) => {
          if (records.get(id) !== record) return;
          // Flush buffered deltas first so local updateAt is current for the monotonic staleness guard
          flushPendingDeltas(id, record);
          withSummaryBridge(id, () => {
            applyPolledConversationSnapshot(data);
          });
          syncPolling(id, record);
        })
        .catch(() => {
          // SSE remains the primary path; polling is only a recovery path for missed frames.
        });
    }, GENERATING_POLL_INTERVAL_MS);
    return;
  }
  if (!generating && record.pollTimer !== null) {
    clearInterval(record.pollTimer);
    record.pollTimer = null;
  }
}

function openStream(id: string, record: StreamRecord, options?: { negotiate?: boolean }): void {
  const controller = new AbortController();
  record.controller = controller;
  setConversationSubscribing(id, true);
  setConversationError(id, null);
  // Engine status is last-frame-wins: clear stale state on reconnect so a missed busy:false
  // cannot leave compaction stuck; the server's initial snapshot frame restores live state.
  setConversationEngineStatus(id, { busy: false });

  // Single data path: SSE open pushes the initial snapshot; avoid parallel GETs (connection budget discipline).
  const token = options?.negotiate === false ? null : negotiationTokenFor(id);
  void transport<ConversationStreamEvent>(
    token ? `conversations/${id}/stream?token=${encodeURIComponent(token)}` : `conversations/${id}/stream`,
    {
      onMessage: ({ event, data }) => {
        if (record.controller !== controller) return;

        if (event === "error" && data.type === "error") {
          toast.error(data.message);
          return;
        }

        // Transient pi engine status: payload has no `type` field; route by event name to engineStatus only.
        if (event === "engine-status") {
          setConversationEngineStatus(id, data as unknown as EngineStatusEventDto);
          return;
        }

        if (event === "snapshot" && data.type === "snapshot") {
          useAppStore.getState().setClockOffset(data.serverTime);
          clearPendingDeltas(record); // Full authoritative snapshot supersedes buffered deltas
          const staleRange = withSummaryBridge(id, () => applyConversationSnapshot(data.conversation));
          rememberNegotiationToken(id, data.conversation.updateAt, data.negotiationToken);
          if (staleRange) void repairStaleNodes(id, staleRange.from, staleRange.to);
          syncPolling(id, record);
          return;
        }

        if (event === "snapshot_meta" && data.type === "snapshot_meta") {
          useAppStore.getState().setClockOffset(data.serverTime);
          const metaOutcome = withSummaryBridge(id, () => applyConversationSnapshotMeta(data));
          if (metaOutcome === "no_detail") {
            // Cache evicted after negotiation was sent: restart stream for a full snapshot.
            queueMicrotask(() => {
              if (record.controller === controller) restartStream(id, record);
            });
            return;
          }
          rememberNegotiationToken(id, data.updateAt, data.negotiationToken);
          syncPolling(id, record);
          return;
        }

        if (event === "text_delta" && data.type === "text_delta") {
          useAppStore.getState().setClockOffset(data.serverTime);
          // Attention pacing: no viewer pinned at bottom -> buffer and flush in order on timer
          if (attentionConversationId !== id) {
            record.pendingDeltas.push(data);
            if (record.deltaFlushTimer === null) {
              record.deltaFlushTimer = setTimeout(() => {
                record.deltaFlushTimer = null;
                const run = () => {
                  if (records.get(id) === record) flushPendingDeltas(id, record);
                };
                // Yield to an idle slice after timer expiry so heavy re-renders avoid active scroll frames;
                // fall back to forced flush after the same timeout if the main thread stays busy.
                if (typeof requestIdleCallback === "function") {
                  requestIdleCallback(run, { timeout: UNFOCUSED_DELTA_FLUSH_MS });
                } else {
                  run();
                }
              }, UNFOCUSED_DELTA_FLUSH_MS);
            }
            return;
          }
          const deltaOutcome = withSummaryBridge(id, () => applyConversationTextDelta(data));
          if (deltaOutcome === "no_detail" || deltaOutcome === "resync") {
            // Missing snapshot or server divergence (dropped frame / structural drift): restart stream for full snapshot.
            queueMicrotask(() => {
              if (record.controller === controller) restartStream(id, record);
            });
            return;
          }
          syncPolling(id, record);
          return;
        }

        if (event !== "node_update" || data.type !== "node_update") return;

        useAppStore.getState().setClockOffset(data.serverTime);
        // Preserve order: flush older buffered deltas before applying this authoritative frame
        flushPendingDeltas(id, record);
        const outcome = withSummaryBridge(id, () => applyConversationNodeUpdate(data));
        if (outcome === "no_detail") {
          // No local snapshot to patch: restart stream to fetch a full snapshot.
          queueMicrotask(() => {
            if (record.controller === controller) restartStream(id, record);
          });
          return;
        }
        syncPolling(id, record);
      },
      onError: (streamError) => {
        if (record.controller !== controller) return;
        // sse() stops reconnecting on 4xx (except 408/429): treat 404 as not found, surface other
        // fatal 4xx errors; recoverable network/5xx errors are retried automatically by sse().
        const fatal =
          streamError instanceof ApiError &&
          streamError.code >= 400 &&
          streamError.code < 500 &&
          streamError.code !== 408 &&
          streamError.code !== 429;
        if (fatal && streamError instanceof ApiError && streamError.code === 404) {
          setConversationSubscribing(id, false);
          return;
        }
        if (fatal) {
          setConversationError(
            id,
            streamError.message || i18n.t("page:conversations.errors.load_detail_failed"),
          );
          setConversationSubscribing(id, false);
          return;
        }
        console.error("Conversation detail SSE error:", streamError);
      },
    },
    { signal: controller.signal },
  );
}

function restartStream(id: string, record: StreamRecord): void {
  record.controller?.abort();
  clearPendingDeltas(record); // Reconnect snapshot supersedes buffered deltas
  // Restarts imply suspect local state (no_detail/resync/refresh): skip negotiation for full snapshot.
  openStream(id, record, { negotiate: false });
}

function closeStream(id: string, record: StreamRecord): void {
  records.delete(id);
  if (record.closeTimer !== null) {
    clearTimeout(record.closeTimer);
    record.closeTimer = null;
  }
  record.controller?.abort();
  record.controller = null;
  clearPendingDeltas(record);
  if (record.pollTimer !== null) {
    clearInterval(record.pollTimer);
    record.pollTimer = null;
  }
  setConversationEngineStatus(id, { busy: false }); // No active subscription; clear stale status
  releaseConversationEntry(id);
}

function releaseStream(id: string, record: StreamRecord): void {
  record.refCount -= 1;
  if (record.refCount > 0 || record.closeTimer !== null) return;
  // StrictMode double-mount tolerance: delay actual close so an immediate re-acquire cancels it.
  record.closeTimer = setTimeout(() => {
    record.closeTimer = null;
    if (record.refCount > 0) return;
    closeStream(id, record);
  }, RELEASE_GRACE_MS);
}

/**
 * Acquire a conversation's detail stream: first ref opens SSE, subsequent refs share it.
 * Returns an idempotent `release`. Active entries are pinned against store LRU eviction.
 */
export function acquireConversationStream(id: string): () => void {
  let record = records.get(id);
  if (record) {
    record.refCount += 1;
    if (record.closeTimer !== null) {
      clearTimeout(record.closeTimer);
      record.closeTimer = null;
    }
  } else {
    record = {
      refCount: 1,
      controller: null,
      pollTimer: null,
      closeTimer: null,
      pendingDeltas: [],
      deltaFlushTimer: null,
    };
    records.set(id, record);
    retainConversationEntry(id);
    openStream(id, record);
  }
  const held = record;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseStream(id, held);
  };
}

/**
 * Force a full refresh by restarting the stream (first frame is a full snapshot).
 * Used after backend mutations (translate, compact, system prompt, title regen).
 * No-op when there is no active subscription.
 */
export function refreshConversation(id: string): void {
  const record = records.get(id);
  if (!record) return;
  restartStream(id, record);
}

// ===== Windowed snapshot imperative entrypoints =====

const olderNodesInFlight = new Set<string>();

/**
 * Page upward: fetch a slice of nodes before the current window (triggered by Virtuoso startReached).
 * No-op if already loading or at start (nodesOffset=0). Restarts the stream to self-heal if
 * the slice is no longer contiguous ("stale") or server reports structural drift (409).
 */
export async function loadOlderConversationNodes(id: string): Promise<void> {
  const detail = getDetail(id);
  const offset = detail?.nodesOffset ?? 0;
  const beforeId = detail?.messages[0]?.id;
  if (!detail || offset === 0 || !beforeId || olderNodesInFlight.has(id)) return;
  olderNodesInFlight.add(id);
  try {
    const page = await fetchConversationNodesPage(id, offset, beforeId);
    const outcome = applyConversationNodesPage(id, page);
    if (outcome === "stale") refreshConversation(id);
  } catch (loadError) {
    if (loadError instanceof ApiError && loadError.code === 409) {
      refreshConversation(id);
    } else {
      // Ignore transient network errors; continued scrolling will retry
      console.error("Load older conversation nodes failed:", loadError);
    }
  } finally {
    olderNodesInFlight.delete(id);
  }
}

const staleRepairInFlight = new Set<string>();

/**
 * Stale prefix repair (paired with mergeConversationSnapshot in lib/conversation-sync.ts):
 * When a windowed snapshot detects local divergence in [from, to), old items are kept in place
 * to avoid increasing react-virtuoso's firstItemIndex. This fetches authoritative slices down
 * from `to` and replaces them in place, aborting on any mismatch (409/OOB/window drift).
 */
async function repairStaleNodes(id: string, from: number, to: number): Promise<void> {
  if (staleRepairInFlight.has(id)) return;
  staleRepairInFlight.add(id);
  try {
    let cursor = to;
    while (cursor > from) {
      const detail = getDetail(id);
      if (!detail) return;
      const anchorId = detail.messages[cursor - (detail.nodesOffset ?? 0)]?.id;
      if (!anchorId) return;
      // Clamp limit to the repair range so slices stay within the loaded window bounds
      const page = await fetchConversationNodesPage(id, cursor, anchorId, Math.min(cursor - from, 200));
      if (page.nodes.length === 0) return;
      const outcome = withSummaryBridge(id, () => applyConversationNodesRangeReplace(id, page));
      if (outcome !== "applied") return;
      cursor = page.offset;
    }
  } catch (repairError) {
    // Ignore network failures; old content remains readable and the next snapshot will re-trigger repair
    console.error("Repair stale conversation nodes failed:", repairError);
  } finally {
    staleRepairInFlight.delete(id);
  }
}

/**
 * Fetch full history on demand for export, share, or searching unloaded nodes via the REST
 * detail endpoint. Returns the full detail, or null on failure (callers must abort rather
 * than proceed with truncated window data).
 */
export async function ensureFullConversationDetail(id: string): Promise<ConversationDto | null> {
  const detail = getDetail(id);
  if (detail && (detail.nodesOffset ?? 0) === 0) return detail;
  try {
    const data = await fetchConversationSnapshot(id);
    withSummaryBridge(id, () => {
      applyPolledConversationSnapshot(data);
    });
    // During generation, 33ms SSE frames advance local updateAt, causing the in-flight full GET
    // to be rejected as stale by the monotonic guard. Since we only need the immutable [0, nodesOffset)
    // prefix, slice it from the fetched snapshot and splice via applyConversationNodesPage.
    // If the seam id no longer matches, fail safely so callers abort.
    const current = getDetail(id);
    const offset = current?.nodesOffset ?? 0;
    if (current && offset > 0 && data.messages[offset]?.id === current.messages[0]?.id) {
      applyConversationNodesPage(id, {
        nodes: data.messages.slice(0, offset),
        stamps: (data.nodeStamps ?? []).slice(0, offset),
        offset: 0,
        updateAt: data.updateAt,
      });
    }
  } catch (fetchError) {
    console.error("Ensure full conversation detail failed:", fetchError);
    return null;
  }
  const next = getDetail(id);
  return next && (next.nodesOffset ?? 0) === 0 ? next : null;
}

/** React subscription hook: holds the conversation stream while mounted (shared across panes). */
export function useConversationSubscription(id: string | null): void {
  React.useEffect(() => {
    if (!id) return;
    return acquireConversationStream(id);
  }, [id]);
}

/** Test-only: inject scripted SSE transport and snapshot fetcher. */
export function installConversationStreamTestSeam(seam: {
  transport?: typeof sse;
  fetchConversationSnapshot?: (id: string) => Promise<ConversationDto>;
  fetchConversationNodesPage?: (id: string, before: number, beforeId: string, limit?: number) => Promise<ConversationNodesPageDto>;
}): void {
  if (seam.transport) transport = seam.transport;
  if (seam.fetchConversationSnapshot) fetchConversationSnapshot = seam.fetchConversationSnapshot;
  if (seam.fetchConversationNodesPage) fetchConversationNodesPage = seam.fetchConversationNodesPage;
}

/** Test-only: close all streams, clear listeners, and reset injections. */
export function resetConversationStreamForTest(): void {
  // closeStream deletes its own entry from records; drain from the front until empty
  while (records.size > 0) {
    const [id, record] = records.entries().next().value!;
    closeStream(id, record);
  }
  summaryListeners.clear();
  negotiationTokens.clear();
  attentionConversationId = null;
  transport = sse;
  fetchConversationSnapshot = defaultFetchSnapshot;
  fetchConversationNodesPage = defaultFetchNodesPage;
}
