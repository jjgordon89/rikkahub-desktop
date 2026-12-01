// Frozen per-conversation snapshots for memory and recent-chats system prompt sections
// to preserve prompt prefix caching across turns. Invalidated on manual memory edits or toggle changes.
import type { Assistant } from "../foundation/types";
import { buildMemoryPrompt, buildRecentChatsPrompt } from "../memory";
import { state } from "../persistence/json-store";

/** [memoryBlock, recentChatsBlock] (either may be empty). */
export type ContextBlocks = readonly [string, string];

const MAX_SNAPSHOTS = 200;
const snapshots = new Map<string, ContextBlocks>();

function snapshotKey(assistant: Assistant, conversationId: string): string {
  // Optional chaining guards unit tests where state is not loaded.
  const globalEnabled = state?.settings?.memorySettings?.globalEnabled === true;
  const flags = `${assistant.enableMemory ? 1 : 0}${globalEnabled ? 1 : 0}${assistant.enableRecentChatsReference ? 1 : 0}`;
  return `${conversationId}|${assistant.id}|${flags}`;
}

function defaultBuild(assistant: Assistant, conversationId: string): ContextBlocks {
  return [buildMemoryPrompt(assistant), buildRecentChatsPrompt(assistant, conversationId)];
}

/** Build and freeze memory/recent-chats blocks on first encode; build param is for unit tests. */
export function frozenContextBlocks(
  assistant: Assistant,
  conversationId: string,
  build: (assistant: Assistant, conversationId: string) => ContextBlocks = defaultBuild,
): ContextBlocks {
  const key = snapshotKey(assistant, conversationId);
  const hit = snapshots.get(key);
  if (hit) {
    // LRU refresh: re-insert to mark as recently used
    snapshots.delete(key);
    snapshots.set(key, hit);
    return hit;
  }
  const blocks = build(assistant, conversationId);
  snapshots.set(key, blocks);
  if (snapshots.size > MAX_SNAPSHOTS) {
    const oldest = snapshots.keys().next().value;
    if (oldest !== undefined) snapshots.delete(oldest);
  }
  return blocks;
}

/** Clear all snapshots when memories are edited in settings or replaced by backup import. */
export function invalidateContextSnapshots(): void {
  snapshots.clear();
}
