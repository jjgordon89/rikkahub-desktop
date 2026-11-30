// ===== Fine-grained conversation detail store =====
//
// Detail state indexed by conversation id: each write only updates the target entry,
// preserving references for all other conversations so sibling panes never re-render.
// Narrow scalar selectors (assistantId, title, systemPrompt, etc.) short-circuit via Object.is.
//
// `entries` acts as an LRU cache (max 20 unretained entries; retained entries are never evicted).
//
// Pure state only (unit-testable); SSE/polling side effects live in conversation-stream.ts.
import { create } from "zustand";

import { applyNodeUpdate, applyTextDelta, mergeConversationSnapshot, prependOlderNodes, replaceNodesRange } from "~/lib/conversation-sync";
import type { ConversationDto, ConversationNodesPageDto, ConversationNodeUpdateEventDto, ConversationSnapshotMetaEventDto, ConversationTextDeltaEventDto, EngineStatusEventDto } from "~/types";

export interface ConversationEntry {
  /** Last known snapshot (including applied streaming deltas); null while awaiting snapshot. */
  detail: ConversationDto | null;
  /** SSE subscription connecting (snapshot not yet received). Loading = subscribing && detail === null. */
  subscribing: boolean;
  /** Fatal error (non-404 4xx); recoverable errors are handled by SSE reconnect. */
  error: string | null;
}

/** Transient pi engine status: only stores busy entries; deleted when busy is false. */
export type EngineBusyStatus = Extract<EngineStatusEventDto, { busy: true }>;

interface ConversationStoreState {
  entries: Record<string, ConversationEntry>;
  /** Per-conversation transient engine status (compacting/retrying), driven by SSE engine-status frames. */
  engineStatus: Record<string, EngineBusyStatus>;
}

const CACHE_MAX = 20;

// Module-level LRU bookkeeping (oldest -> newest). Retained ids are exempt from eviction.
const cachedOrder: string[] = [];
const retention = new Map<string, number>();

function touchLru(id: string): void {
  const index = cachedOrder.indexOf(id);
  if (index >= 0) cachedOrder.splice(index, 1);
  cachedOrder.push(id);
}

function dropLru(id: string): void {
  const index = cachedOrder.indexOf(id);
  if (index >= 0) cachedOrder.splice(index, 1);
}

/** Evict least-recently-used unretained entries over capacity; returns same ref if nothing evicted. */
function evictOverflow(entries: Record<string, ConversationEntry>): Record<string, ConversationEntry> {
  let unretained = cachedOrder.filter((id) => !retention.has(id)).length;
  if (unretained <= CACHE_MAX) return entries;
  const next = { ...entries };
  while (unretained > CACHE_MAX) {
    const victim = cachedOrder.find((id) => !retention.has(id));
    if (victim === undefined) break;
    delete next[victim];
    dropLru(victim);
    unretained -= 1;
  }
  return next;
}

function writeEntry(
  entries: Record<string, ConversationEntry>,
  id: string,
  entry: ConversationEntry,
): Record<string, ConversationEntry> {
  touchLru(id);
  return evictOverflow({ ...entries, [id]: entry });
}

const EMPTY_ENTRY: ConversationEntry = { detail: null, subscribing: false, error: null };

export const useConversationStore = create<ConversationStoreState>(() => ({
  entries: {},
  engineStatus: {},
}));

/** Apply snapshot, clear errors/subscribing, and merge windowed snapshots with cached prefix.
 *  Returns stale range [from, to) to refetch, or null if no repair is needed. */
export function applyConversationSnapshot(
  conversation: ConversationDto,
): { from: number; to: number } | null {
  let staleRange: { from: number; to: number } | null = null;
  useConversationStore.setState((state) => {
    const merge = mergeConversationSnapshot(state.entries[conversation.id]?.detail ?? null, conversation);
    staleRange = merge.staleRange;
    return {
      entries: writeEntry(state.entries, conversation.id, {
        detail: merge.detail,
        subscribing: false,
        error: null,
      }),
    };
  });
  return staleRange;
}

/**
 * Prepend an older history page. Returns "no_detail" if evicted, or "stale" if window shifted.
 */
export function applyConversationNodesPage(
  id: string,
  page: ConversationNodesPageDto,
): "applied" | "stale" | "no_detail" {
  let result: "applied" | "stale" | "no_detail" = "applied";
  useConversationStore.setState((state) => {
    const entry = state.entries[id];
    if (!entry?.detail) {
      result = "no_detail";
      return state;
    }
    const next = prependOlderNodes(entry.detail, page);
    if (next === "stale") {
      result = "stale";
      return state;
    }
    return { entries: writeEntry(state.entries, id, { ...entry, detail: next }) };
  });
  return result;
}

/**
 * Replace a stale range in place without changing window length or nodesOffset.
 */
export function applyConversationNodesRangeReplace(
  id: string,
  page: ConversationNodesPageDto,
): "applied" | "stale" | "no_detail" {
  let result: "applied" | "stale" | "no_detail" = "applied";
  useConversationStore.setState((state) => {
    const entry = state.entries[id];
    if (!entry?.detail) {
      result = "no_detail";
      return state;
    }
    const next = replaceNodesRange(entry.detail, page);
    if (next === "stale") {
      result = "stale";
      return state;
    }
    return { entries: writeEntry(state.entries, id, { ...entry, detail: next }) };
  });
  return result;
}

/**
 * Apply a streaming node_update delta. Returns "no_detail" if no local snapshot exists.
 */
export function applyConversationNodeUpdate(
  event: ConversationNodeUpdateEventDto,
): "applied" | "no_detail" {
  const id = event.conversationId;
  let result: "applied" | "no_detail" = "applied";
  useConversationStore.setState((state) => {
    const entry = state.entries[id];
    if (!entry?.detail) {
      result = "no_detail";
      return state;
    }
    const next = applyNodeUpdate(entry.detail, event);
    if (next === entry.detail && !entry.subscribing && entry.error === null) return state;
    return {
      entries: writeEntry(state.entries, id, { detail: next, subscribing: false, error: null }),
    };
  });
  return result;
}

/**
 * Apply lightweight snapshot_meta when cache matches server: confirms subscription and generation status.
 */
export function applyConversationSnapshotMeta(
  event: ConversationSnapshotMetaEventDto,
): "applied" | "no_detail" {
  const id = event.conversationId;
  let result: "applied" | "no_detail" = "applied";
  useConversationStore.setState((state) => {
    const entry = state.entries[id];
    if (!entry?.detail) {
      result = "no_detail";
      return state;
    }
    const detail = entry.detail;
    const next =
      detail.updateAt === event.updateAt && detail.isGenerating === event.isGenerating
        ? detail
        : { ...detail, updateAt: event.updateAt, isGenerating: event.isGenerating };
    if (next === detail && !entry.subscribing && entry.error === null) return state;
    return {
      entries: writeEntry(state.entries, id, { detail: next, subscribing: false, error: null }),
    };
  });
  return result;
}

/**
 * Apply a text_delta frame. Returns "no_detail" or "resync" if caller must refetch full snapshot.
 */
export function applyConversationTextDelta(
  event: ConversationTextDeltaEventDto,
): "applied" | "no_detail" | "resync" {
  const id = event.conversationId;
  let result: "applied" | "no_detail" | "resync" = "applied";
  useConversationStore.setState((state) => {
    const entry = state.entries[id];
    if (!entry?.detail) {
      result = "no_detail";
      return state;
    }
    const next = applyTextDelta(entry.detail, event);
    if (next === "resync") {
      result = "resync";
      return state;
    }
    if (next === entry.detail && !entry.subscribing && entry.error === null) return state;
    return {
      entries: writeEntry(state.entries, id, { detail: next, subscribing: false, error: null }),
    };
  });
  return result;
}

/**
 * Apply polling fallback snapshot with monotonic updateAt guard so stale polls do not overwrite SSE deltas.
 */
export function applyPolledConversationSnapshot(conversation: ConversationDto): boolean {
  let accepted = false;
  useConversationStore.setState((state) => {
    const entry = state.entries[conversation.id];
    if (entry?.detail && conversation.updateAt < entry.detail.updateAt) return state;
    accepted = true;
    return {
      entries: writeEntry(state.entries, conversation.id, {
        ...(entry ?? EMPTY_ENTRY),
        detail: conversation,
      }),
    };
  });
  return accepted;
}

export function setConversationSubscribing(id: string, subscribing: boolean): void {
  useConversationStore.setState((state) => {
    const entry = state.entries[id] ?? EMPTY_ENTRY;
    if (entry.subscribing === subscribing) return state;
    return { entries: writeEntry(state.entries, id, { ...entry, subscribing }) };
  });
}

export function setConversationError(id: string, error: string | null): void {
  useConversationStore.setState((state) => {
    const entry = state.entries[id] ?? EMPTY_ENTRY;
    if (entry.error === error) return state;
    return { entries: writeEntry(state.entries, id, { ...entry, error }) };
  });
}

/** Update transient pi engine status (idempotent; deletes key when busy=false, preserves startedAt). */
export function setConversationEngineStatus(id: string, status: EngineStatusEventDto): void {
  useConversationStore.setState((state) => {
    if (!status.busy) {
      if (!(id in state.engineStatus)) return state;
      const next = { ...state.engineStatus };
      delete next[id];
      return { engineStatus: next };
    }
    const startedAt = status.startedAt ?? state.engineStatus[id]?.startedAt ?? Date.now();
    return { engineStatus: { ...state.engineStatus, [id]: { ...status, startedAt } } };
  });
}

/** Narrow selector for per-conversation engine status (undefined when idle). */
export function useConversationEngineStatus(id: string | null): EngineBusyStatus | undefined {
  return useConversationStore((state) => (id ? state.engineStatus[id] : undefined));
}

/** Explicitly evict a conversation entry (e.g. on delete or reset). */
export function evictConversations(ids: readonly string[]): void {
  useConversationStore.setState((state) => {
    const present = ids.filter((id) => id in state.entries || id in state.engineStatus);
    if (present.length === 0) return state;
    const next = { ...state.entries };
    const nextStatus = { ...state.engineStatus };
    for (const id of present) {
      delete next[id];
      delete nextStatus[id];
      dropLru(id);
    }
    return { entries: next, engineStatus: nextStatus };
  });
}

/** Retain a conversation entry so it is exempt from LRU eviction while subscribed. */
export function retainConversationEntry(id: string): void {
  retention.set(id, (retention.get(id) ?? 0) + 1);
}

/** Release a conversation entry; returns to normal LRU eviction once refcount reaches 0. */
export function releaseConversationEntry(id: string): void {
  const count = (retention.get(id) ?? 0) - 1;
  if (count > 0) {
    retention.set(id, count);
    return;
  }
  retention.delete(id);
  useConversationStore.setState((state) => {
    const next = evictOverflow(state.entries);
    return next === state.entries ? state : { entries: next };
  });
}

/** Convenience selector for a conversation entry; always returns undefined when id is null. */
export function useConversationEntry(id: string | null): ConversationEntry | undefined {
  return useConversationStore((state) => (id ? state.entries[id] : undefined));
}

/** Test-only helper: reset all store entries and LRU bookkeeping. */
export function resetConversationStoreForTest(): void {
  cachedOrder.length = 0;
  retention.clear();
  useConversationStore.setState({ entries: {}, engineStatus: {} });
}
