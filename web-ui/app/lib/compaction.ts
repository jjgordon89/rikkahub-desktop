// lib/compaction.ts — Pure helper for locating compaction boundary dividers.
// Anchors the divider below the latest message at compaction time, unifying both compaction modes.
import type { UIMessage } from "~/types";

/** Whether the compaction divider should render below this message. */
export function isCompactionBoundaryMessage(message: Pick<UIMessage, "annotations">): boolean {
  return (message.annotations ?? []).some((annotation) => annotation.type === "compaction_boundary");
}
