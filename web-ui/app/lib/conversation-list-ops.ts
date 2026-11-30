// Pure conversation list operations (FE-P1-3: extracted from hooks/use-conversation-list.ts for testing).
// Defines sorting, pagination merge, and head-refresh semantics.
// Behavior contract in conversation-list-ops.test.ts.
import type { ConversationListDto } from "~/types";

/** Pinned first, then by updateAt descending. Does not mutate input array. */
export function sortConversationList(items: ConversationListDto[]): ConversationListDto[] {
  return [...items].sort((left, right) => {
    if (left.isPinned !== right.isPinned) {
      return left.isPinned ? -1 : 1;
    }
    return right.updateAt - left.updateAt;
  });
}

/** Merge by id (incoming wins), then sort. Used for paginated load-more. */
export function mergeConversationList(
  base: ConversationListDto[],
  incoming: ConversationListDto[],
): ConversationListDto[] {
  const conversationById = new Map(base.map((item) => [item.id, item]));
  for (const item of incoming) {
    conversationById.set(item.id, item);
  }
  return sortConversationList(Array.from(conversationById.values()));
}

/** Refresh first replaceCount items: incoming replaces head, tail is kept minus duplicate IDs. */
export function refreshConversationList(
  previous: ConversationListDto[],
  incoming: ConversationListDto[],
  replaceCount: number,
): ConversationListDto[] {
  const incomingIds = new Set(incoming.map((item) => item.id));
  const tail = previous.slice(replaceCount).filter((item) => !incomingIds.has(item.id));
  return sortConversationList([...incoming, ...tail]);
}
