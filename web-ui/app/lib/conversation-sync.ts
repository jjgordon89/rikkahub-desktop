// Conversation detail SSE delta application (extracted for unit testing).
// - node_update: full node replacement;
// - text_delta: in-place text/reasoning append preserving untouched references;
// - windowed snapshot: verifiable prefix merge via nodeStamps.
// See conversation-sync.test.ts for behavior contracts.
import type {
  ConversationDto,
  ConversationNodesPageDto,
  ConversationNodeUpdateEventDto,
  ConversationTextDeltaEventDto,
  MessagePart,
} from "~/types";

export function applyNodeUpdate(
  conversation: ConversationDto,
  event: ConversationNodeUpdateEventDto,
): ConversationDto {
  if (conversation.id !== event.conversationId) {
    return conversation;
  }

  const offset = conversation.nodesOffset ?? 0;
  const nextNodes = [...conversation.messages];
  const nextStamps = conversation.nodeStamps ? [...conversation.nodeStamps] : undefined;
  const indexById = nextNodes.findIndex((node) => node.id === event.nodeId);
  let absIndex: number;

  if (indexById >= 0) {
    nextNodes[indexById] = event.node;
    absIndex = offset + indexById;
  } else {
    if (event.nodeIndex < 0) {
      return conversation; // Guard against malformed frame
    }
    if (event.nodeIndex < offset) {
      // Unloaded node before the current window: update its stamp only so future merges detect changes.
      if (nextStamps && event.nodeIndex < nextStamps.length) {
        nextStamps[event.nodeIndex] = event.stamp;
        return {
          ...conversation,
          nodeStamps: nextStamps,
          updateAt: event.updateAt,
          isGenerating: event.isGenerating,
        };
      }
      return { ...conversation, updateAt: event.updateAt, isGenerating: event.isGenerating };
    }
    const local = event.nodeIndex - offset;
    if (local < nextNodes.length) {
      nextNodes[local] = event.node; // Fallback to index replacement when id not found
    } else {
      nextNodes.push(event.node); // Append (also handles out-of-order frames past current length)
    }
    absIndex = offset + Math.min(local, nextNodes.length - 1);
  }

  if (nextStamps) {
    while (nextStamps.length < absIndex) nextStamps.push(""); // Placeholder gap for out-of-order frames
    nextStamps[absIndex] = event.stamp;
  }

  return {
    ...conversation,
    messages: nextNodes,
    ...(nextStamps ? { nodeStamps: nextStamps } : {}),
    updateAt: event.updateAt,
    isGenerating: event.isGenerating,
  };
}

/** Result of mergeConversationSnapshot: merged detail + optional stale range to repair. */
export interface SnapshotMergeResult {
  detail: ConversationDto;
  /** Local range [from, to) that diverged from server (kept for rendering until refetched); null if clean. */
  staleRange: { from: number; to: number } | null;
}

/**
 * Merge a windowed snapshot [nodesOffset, total) with locally loaded older nodes.
 * Matching nodes keep their references. Mismatched ranges are kept in place (avoiding
 * react-virtuoso firstItemIndex increases) and reported via staleRange for background repair.
 */
export function mergeConversationSnapshot(
  existing: ConversationDto | null,
  incoming: ConversationDto,
): SnapshotMergeResult {
  const inOffset = incoming.nodesOffset ?? 0;
  if (inOffset === 0 || !existing || existing.id !== incoming.id) {
    return { detail: incoming, staleRange: null };
  }
  const exOffset = existing.nodesOffset ?? 0;
  const exStamps = existing.nodeStamps;
  const inStamps = incoming.nodeStamps;
  if (!exStamps || !inStamps || exOffset >= inOffset) return { detail: incoming, staleRange: null };
  if (exOffset + existing.messages.length < inOffset) return { detail: incoming, staleRange: null };

  let keepStart = inOffset;
  while (keepStart > exOffset) {
    const abs = keepStart - 1;
    const localNode = existing.messages[abs - exOffset];
    const stamp = exStamps[abs];
    if (!localNode || !stamp || stamp !== inStamps[abs]) break;
    keepStart = abs;
  }

  const detail: ConversationDto = {
    ...incoming,
    messages: [...existing.messages.slice(0, inOffset - exOffset), ...incoming.messages],
    nodesOffset: exOffset,
  };
  if (keepStart === exOffset) return { detail, staleRange: null };

  const nextStamps = [...inStamps];
  for (let abs = exOffset; abs < keepStart; abs++) {
    nextStamps[abs] = exStamps[abs] ?? "";
  }
  detail.nodeStamps = nextStamps;
  return { detail, staleRange: { from: exOffset, to: keepStart } };
}

/**
 * Prepend an older history page. Must be contiguous with current nodesOffset, otherwise returns "stale".
 */
export function prependOlderNodes(
  conversation: ConversationDto,
  page: ConversationNodesPageDto,
): ConversationDto | "stale" {
  const offset = conversation.nodesOffset ?? 0;
  if (offset === 0 || page.nodes.length === 0) return "stale";
  if (page.offset + page.nodes.length !== offset) return "stale";
  const nextStamps = conversation.nodeStamps ? [...conversation.nodeStamps] : undefined;
  if (nextStamps) {
    for (let i = 0; i < page.stamps.length; i++) {
      const stamp = page.stamps[i];
      if (stamp !== undefined) nextStamps[page.offset + i] = stamp;
    }
  }
  return {
    ...conversation,
    messages: [...page.nodes, ...conversation.messages],
    nodesOffset: page.offset,
    ...(nextStamps ? { nodeStamps: nextStamps } : {}),
  };
}

/**
 * Replace a stale range in place without changing length or nodesOffset. Returns "stale" if out of bounds.
 */
export function replaceNodesRange(
  conversation: ConversationDto,
  page: ConversationNodesPageDto,
): ConversationDto | "stale" {
  const offset = conversation.nodesOffset ?? 0;
  if (page.nodes.length === 0) return "stale";
  if (page.offset < offset) return "stale";
  if (page.offset + page.nodes.length > offset + conversation.messages.length) return "stale";
  const nextNodes = [...conversation.messages];
  for (let i = 0; i < page.nodes.length; i++) {
    nextNodes[page.offset - offset + i] = page.nodes[i]!;
  }
  const nextStamps = conversation.nodeStamps ? [...conversation.nodeStamps] : undefined;
  if (nextStamps) {
    for (let i = 0; i < page.stamps.length; i++) {
      const stamp = page.stamps[i];
      if (stamp !== undefined) nextStamps[page.offset + i] = stamp;
    }
  }
  return {
    ...conversation,
    messages: nextNodes,
    ...(nextStamps ? { nodeStamps: nextStamps } : {}),
  };
}

/**
 * Apply a text_delta frame. Returns "resync" if local state diverges from server.
 * Idempotent when local length is within [baseLen, baseLen + text.length].
 */
export function applyTextDelta(
  conversation: ConversationDto,
  event: ConversationTextDeltaEventDto,
): ConversationDto | "resync" {
  if (conversation.id !== event.conversationId) {
    return conversation;
  }

  const nodeIndex = conversation.messages.findIndex((node) => node.id === event.nodeId);
  if (nodeIndex < 0) return "resync";
  const node = conversation.messages[nodeIndex]!;
  const messageIndex = node.messages.findIndex((msg) => msg.id === event.messageId);
  if (messageIndex < 0) return "resync";
  const message = node.messages[messageIndex]!;

  const parts = [...message.parts];
  let changed = false;
  for (const delta of event.deltas) {
    const part = parts[delta.partIndex];
    if (!part || typeof part !== "object") return "resync";
    // Tool part delta: appends to the single text entry in output (bash streaming output).
    const toolEntry =
      part.type === "tool" && Array.isArray(part.output) && part.output.length === 1
        && part.output[0] && typeof part.output[0] === "object" && !Array.isArray(part.output[0])
        && (part.output[0] as { type?: unknown }).type === "text"
        && typeof (part.output[0] as { text?: unknown }).text === "string"
        ? (part.output[0] as { type: "text"; text: string })
        : null;
    let current: string;
    if (part.type === "text" && typeof part.text === "string") {
      current = part.text;
    } else if (part.type === "reasoning" && typeof part.reasoning === "string") {
      current = part.reasoning;
    } else if (toolEntry) {
      current = toolEntry.text;
    } else {
      return "resync";
    }
    if (current.length < delta.baseLen || current.length > delta.baseLen + delta.text.length) {
      return "resync";
    }
    const suffix = delta.text.slice(current.length - delta.baseLen);
    if (!suffix) continue;
    parts[delta.partIndex] =
      part.type === "text"
        ? { ...part, text: current + suffix }
        : part.type === "reasoning"
          ? { ...part, reasoning: current + suffix }
          : ({ ...part, output: [{ ...toolEntry!, text: current + suffix }] } as MessagePart);
    changed = true;
  }
  if (!changed && conversation.updateAt === event.updateAt && conversation.isGenerating === event.isGenerating) {
    return conversation;
  }

  const nextMessages = [...node.messages];
  nextMessages[messageIndex] = { ...message, parts };
  const nextNodes = [...conversation.messages];
  nextNodes[nodeIndex] = { ...node, messages: nextMessages };
  return {
    ...conversation,
    messages: nextNodes,
    updateAt: event.updateAt,
    isGenerating: event.isGenerating,
  };
}
