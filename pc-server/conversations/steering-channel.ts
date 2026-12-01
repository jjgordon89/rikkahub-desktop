// conversations/steering-channel.ts — Per-conversation steering channel for mid-generation user input
// Delivers queued user messages at the next model request boundary (chat tool-loop or pi session.steer).
// The FIFO message queue remains the source of truth; items withdrawn/edited before drain are skipped.
import type { MessagePart } from "../foundation/types";
import { textFromParts } from "../foundation/utils";

interface SteeringItem {
  /** Same id as the FIFO queue item (source-of-truth key). */
  id: string;
  parts: MessagePart[];
}

const channels = new Map<string, SteeringItem[]>();

/** Push text-bearing queued messages into the steering channel (attachment-only items stay in FIFO queue). */
export function pushSteeringMessage(conversationId: string, itemId: string, parts: MessagePart[]): void {
  if (textFromParts(parts).trim().length === 0) return;
  let ch = channels.get(conversationId);
  if (!ch) {
    ch = [];
    channels.set(conversationId, ch);
  }
  // Idempotent: keep latest content on duplicate id.
  const idx = ch.findIndex((it) => it.id === itemId);
  const item: SteeringItem = { id: itemId, parts: parts.map((p) => ({ ...p })) };
  if (idx >= 0) ch[idx] = item;
  else ch.push(item);
}

/** Drain all pending steering messages at a round boundary, filtering by isStillQueued. */
export function drainSteeringMessages(
  conversationId: string,
  isStillQueued: (itemId: string) => boolean,
): SteeringItem[] {
  const ch = channels.get(conversationId);
  if (!ch || ch.length === 0) return [];
  const taken = ch.splice(0, ch.length);
  // Filter out items no longer present in the FIFO queue.
  return taken.filter((it) => isStillQueued(it.id));
}

/** Remove an item by id (called when a queued item is edited). */
export function removeSteeringMessage(conversationId: string, itemId: string): void {
  const ch = channels.get(conversationId);
  if (!ch) return;
  const idx = ch.findIndex((it) => it.id === itemId);
  if (idx >= 0) ch.splice(idx, 1);
}

/** Discard uninjected steering items on generation end or conversation cleanup. */
export function clearSteeringChannel(conversationId: string): void {
  channels.delete(conversationId);
}
