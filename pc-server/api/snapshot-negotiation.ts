// api/snapshot-negotiation.ts — Conversation snapshot negotiation token (Topic 2 I-1, pure functions, unit-tested)
//
// Problem: every conversation SSE connect (switch/reconnect) unconditionally pushes a full snapshot; large conversations (10MB+)
// end up re-serializing, transferring, parsing, and replacing the whole tree even when switching away and back with no changes.
//
// Solution: server attaches an opaque negotiation token to each snapshot frame; on reconnect, client sends its cached
// token (?token=); if it matches the current token, server sends only a lightweight snapshot_meta frame
// (client reuses cache), otherwise sends a full snapshot. Client never interprets the token.
//
// Token = `${updateAt}:${structuralFingerprint}`. updateAt is the primary criterion (bumped on any content change);
// structural fingerprint (FNV-1a over nodes/messages/part lengths, O(structure) independent of text size) closes
// the same-millisecond collision window where updateAt matches despite different content. Extreme collisions beyond that
// (same ms + equal-length in-place edit) have near-zero probability and self-heal on any subsequent change — data is never at risk,
// worst case is a single stale view.

import type { Conversation } from "../foundation/types";
import { queueSnapshotFor } from "../conversations/message-queue";

/** FNV-1a 32-bit, incrementally fed with strings. */
function fnv1a(hash: number, text: string): number {
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

export function conversationNegotiationToken(conversation: Conversation): string {
  let h = 0x811c9dc5;
  h = fnv1a(h, conversation.title);
  h = fnv1a(h, conversation.systemPrompt ?? "\u0000");
  h = fnv1a(h, `${conversation.isPinned ? 1 : 0}|${conversation.chatSuggestions.length}|${conversation.messages.length}`);
  for (const node of conversation.messages) {
    h = fnv1a(h, `${node.id}|${node.selectIndex}|${node.messages.length}`);
    for (const msg of node.messages) {
      h = fnv1a(h, `${msg.id}|${msg.parts.length}|${msg.finishedAt ?? ""}|${msg.translation?.length ?? -1}`);
      for (const part of msg.parts) {
        if (!part || typeof part !== "object") continue;
        const textLen =
          part.type === "text" && typeof part.text === "string"
            ? part.text.length
            : part.type === "reasoning" && typeof part.reasoning === "string"
              ? part.reasoning.length
              : -1;
        h = fnv1a(h, `${String(part.type ?? "")}:${textLen}`);
      }
    }
  }
  // In-memory message send queue is not part of the content stamp, but queue changes (enqueue/dispatch/pause) must invalidate the cache token —
  // otherwise switching away and back would hit snapshot_meta cache and leave the queue panel stale. Fold queue signature into the token.
  const queue = queueSnapshotFor(conversation.id);
  h = fnv1a(h, queue ? `${queue.items.length}|${queue.held ?? "-"}|${queue.items.map((i) => i.id).join(",")}` : "∅");
  return `${conversation.updateAt}:${h.toString(36)}`;
}
