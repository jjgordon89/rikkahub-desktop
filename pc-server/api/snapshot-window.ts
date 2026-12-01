// api/snapshot-window.ts — Windowed conversation snapshots (pure functions)
// Sends the most recent SNAPSHOT_NODE_WINDOW nodes plus a full wyhash64 nodeStamps list
// so clients can verify and retain previously loaded prefix nodes without full-history broadcasts.
import { toMessageNodeDtos } from "../conversations";
import { queueSnapshotFor } from "../conversations/message-queue";
import type { Conversation, MessageNode } from "../foundation/types";
import type { ConversationDto } from "../foundation/types/dto";

/** Number of recent nodes included in snapshots (env override for testing pagination). */
export const SNAPSHOT_NODE_WINDOW = (() => {
  const raw = Number(process.env.RIKKA_SNAPSHOT_NODE_WINDOW ?? "");
  return Number.isInteger(raw) && raw >= 2 ? raw : 60;
})();

/**
 * Node content stamp: wyhash64 of node JSON; changes on any visible mutation.
 */
export function nodeStamp(node: MessageNode): string {
  return Bun.hash.wyhash(JSON.stringify(node)).toString(36);
}

/**
 * Build snapshot DTO with windowed messages and full nodeStamps list (windowNodes=Infinity sends all).
 */
export function toSnapshotConversationDto(
  conversation: Conversation,
  isGenerating: boolean,
  windowNodes: number = SNAPSHOT_NODE_WINDOW,
): ConversationDto {
  const total = conversation.messages.length;
  const offset = Math.max(0, total - windowNodes);
  return {
    ...conversation,
    messages: toMessageNodeDtos(offset === 0 ? conversation.messages : conversation.messages.slice(offset)),
    isGenerating,
    nodesOffset: offset,
    nodeStamps: conversation.messages.map(nodeStamp),
    // Transient in-memory message send queue snapshot (null when empty).
    messageQueue: queueSnapshotFor(conversation.id),
  };
}
