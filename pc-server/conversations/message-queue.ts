// conversations/message-queue.ts — Per-conversation message send queue (in-memory, engine-agnostic)
//
// Queues pending generations while user messages are already persisted to conversation history.
// Terminal states: Completed -> dispatch next; Failed -> pause (wait for resume); Interrupted (user stop) -> hold.
// Callers are responsible for calling broadcastQueueState after mutations.

import type { MessagePart } from "../foundation/types";
import { id } from "../foundation/utils";
import { textFromParts } from "../foundation/utils";
import { clearSteeringChannel } from "./steering-channel";

/** Single queued item (engine-agnostic). parts is an immutable snapshot; waitingReply is for voice mode. */
export interface QueuedGeneration {
  id: string;
  parts: MessagePart[];
  createdAt: number;
  waitingReply?: boolean;
}

interface QueueState {
  items: QueuedGeneration[];
  /** Auto-paused on failure: retains all queued items until explicitly resumed. */
  paused: boolean;
  /** Held after user interrupt: retains items without dispatching until resumed or a new direct send. */
  heldByInterrupt: boolean;
}

/** Wire snapshot shape shared by SSE frames and conversation detail DTOs. */
export interface MessageQueueSnapshotItem {
  id: string;
  preview: string;
  hasAttachments: boolean;
  createdAt: number;
}

/** Hold reason for UI display: 'failed' (auto-paused on error) or 'interrupted' (held after user stop). */
export type MessageQueueHoldReason = "failed" | "interrupted";

export interface MessageQueueSnapshot {
  items: MessageQueueSnapshotItem[];
  /** null = actively queued (auto-dispatches after current reply). */
  held: MessageQueueHoldReason | null;
}

/** Per-conversation in-memory send queue registry. */
const queues = new Map<string, QueueState>();

/** Voice-mode reply channel keyed by `${conversationId}:${queuedItemId}`; resolves to reply text or null. */
const queuedReplyWaiters = new Map<string, (text: string | null) => void>();

function replyKey(conversationId: string, queuedItemId: string): string {
  return `${conversationId}:${queuedItemId}`;
}

/** Register a waiter for a queued item's reply text; resolves exactly once. */
export function waitForQueuedReply(conversationId: string, queuedItemId: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    // Single-waiter semantics: resolve any previous waiter with null to avoid leaks.
    deliverQueuedReply(conversationId, queuedItemId, null);
    queuedReplyWaiters.set(replyKey(conversationId, queuedItemId), resolve);
  });
}

/** Deliver reply text on completion; idempotent no-op if no waiter exists. */
export function deliverQueuedReply(conversationId: string, queuedItemId: string, text: string | null): void {
  const key = replyKey(conversationId, queuedItemId);
  const resolve = queuedReplyWaiters.get(key);
  if (!resolve) return;
  queuedReplyWaiters.delete(key);
  resolve(text && text.trim().length > 0 ? text : null);
}

function ensureQueue(conversationId: string): QueueState {
  let q = queues.get(conversationId);
  if (!q) {
    q = { items: [], paused: false, heldByInterrupt: false };
    queues.set(conversationId, q);
  }
  return q;
}

/** Enqueue a pending generation with an immutable copy of parts. */
export function enqueueMessage(conversationId: string, parts: MessagePart[], opts?: { waitingReply?: boolean }): QueuedGeneration {
  const item: QueuedGeneration = { id: id(), parts: parts.map((p) => ({ ...p })), createdAt: Date.now(), waitingReply: opts?.waitingReply };
  ensureQueue(conversationId).items.push(item);
  return item;
}

/** Dequeue the head item (caller handles paused/busy gating); returns undefined if empty. */
export function shiftNextQueued(conversationId: string): QueuedGeneration | undefined {
  return queues.get(conversationId)?.items.shift();
}

export function isQueuePaused(conversationId: string): boolean {
  const q = queues.get(conversationId);
  return q?.paused ?? false;
}

/** Whether the queue is held due to user interrupt (orthogonal to paused). */
export function isQueueHeldByInterrupt(conversationId: string): boolean {
  const q = queues.get(conversationId);
  return q?.heldByInterrupt ?? false;
}

/** Hold the queue on user interrupt (creates queue state if needed so newly queued items are also held). */
export function holdMessageQueue(conversationId: string): void {
  ensureQueue(conversationId).heldByInterrupt = true;
}

/** Clear interrupt hold without touching paused state. */
export function releaseMessageQueueHold(conversationId: string): void {
  const q = queues.get(conversationId);
  if (q) q.heldByInterrupt = false;
}

export function queueLength(conversationId: string): number {
  return queues.get(conversationId)?.items.length ?? 0;
}

export function hasQueuedMessages(conversationId: string): boolean {
  return queueLength(conversationId) > 0;
}

export function pauseMessageQueue(conversationId: string): void {
  ensureQueue(conversationId).paused = true;
}

export function resumeMessageQueue(conversationId: string): void {
  const q = queues.get(conversationId);
  if (q) {
    q.paused = false;
    // Explicit user resume clears both paused and heldByInterrupt.
    q.heldByInterrupt = false;
  }
}

/** Remove a queued item by id (resolving any voice waiter with null); returns the removed item or null. */
export function removeQueuedMessage(conversationId: string, itemId: string): QueuedGeneration | null {
  const q = queues.get(conversationId);
  if (!q) return null;
  const idx = q.items.findIndex((it) => it.id === itemId);
  if (idx < 0) return null;
  const [removed] = q.items.splice(idx, 1);
  if (removed) deliverQueuedReply(conversationId, removed.id, null);
  return removed ?? null;
}

/** Update a queued item's parts in place without changing FIFO order; returns false if not found. */
export function editQueuedMessage(conversationId: string, itemId: string, parts: MessagePart[]): boolean {
  const q = queues.get(conversationId);
  const item = q?.items.find((it) => it.id === itemId);
  if (!item) return false;
  item.parts = parts.map((p) => ({ ...p }));
  return true;
}

/** Clear a conversation's queue and resolve any pending voice waiters with null. */
export function clearMessageQueue(conversationId: string): void {
  queues.delete(conversationId);
  for (const [key, resolve] of Array.from(queuedReplyWaiters)) {
    if (key.startsWith(`${conversationId}:`)) {
      queuedReplyWaiters.delete(key);
      resolve(null);
    }
  }
  // Also clear steering channel for this conversation.
  clearSteeringChannel(conversationId);
}

/** Build truncated preview text from parts. */
function previewOf(parts: MessagePart[]): string {
  const text = textFromParts(parts).replace(/\s+/g, " ").trim();
  return text.length > 120 ? text.slice(0, 120) + "…" : text;
}

function hasAttachments(parts: MessagePart[]): boolean {
  return parts.some((p) => p.type === "image" || p.type === "video" || p.type === "audio" || p.type === "document");
}

/** Build wire snapshot (returns null when queue is empty). */
export function queueSnapshotFor(conversationId: string): MessageQueueSnapshot | null {
  const q = queues.get(conversationId);
  if (!q || q.items.length === 0) return null;
  return {
    items: q.items.map((it) => ({
      id: it.id,
      preview: previewOf(it.parts),
      hasAttachments: hasAttachments(it.parts),
      createdAt: it.createdAt,
    })),
    held: q.paused ? "failed" : q.heldByInterrupt ? "interrupted" : null,
  };
}

/** Optional callback invoked when a queued item is dispatched (used by voice mode reply tracking). */
let queuedDispatchListener: ((conversationId: string, item: QueuedGeneration) => void) | null = null;
export function setOnQueuedGenerationDispatched(listener: ((conversationId: string, item: QueuedGeneration) => void) | null): void {
  queuedDispatchListener = listener;
}
export function notifyQueuedGenerationDispatched(conversationId: string, item: QueuedGeneration): void {
  queuedDispatchListener?.(conversationId, item);
}
