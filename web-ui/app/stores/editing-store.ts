// stores/editing-store.ts — Per-conversation global state for message editing bindings
//
// Keyed by conversationId in memory (matching drafts store) so switching conversations or
// unmounting panes preserves the active edit binding alongside draft text/attachments.
// Cleared explicitly on submit, cancel, or suggestion click. Not persisted across restarts.
import { create } from "zustand";

/** Payload for an active edit binding (sourceParts holds original message parts for in-place
 *  replacement via buildEditedParts; textPartIndex locates the text part being edited). */
export interface EditingSession {
  messageId: string;
  sourceParts: import("~/types").UIMessagePart[];
  textPartIndex: number | null;
}

interface EditingStoreState {
  byConversation: Record<string, EditingSession>;
  beginEdit: (conversationId: string, session: EditingSession) => void;
  endEdit: (conversationId: string) => void;
  /** Clear binding when a conversation is deleted to avoid orphaned entries. */
  endEditMany: (conversationIds: readonly string[]) => void;
}

export const useEditingStore = create<EditingStoreState>((set) => ({
  byConversation: {},
  beginEdit: (conversationId, session) =>
    set((state) => ({
      byConversation: { ...state.byConversation, [conversationId]: session },
    })),
  endEdit: (conversationId) =>
    set((state) => {
      if (!(conversationId in state.byConversation)) return state;
      const next = { ...state.byConversation };
      delete next[conversationId];
      return { byConversation: next };
    }),
  endEditMany: (conversationIds) =>
    set((state) => {
      const present = conversationIds.filter((id) => id in state.byConversation);
      if (present.length === 0) return state;
      const next = { ...state.byConversation };
      for (const id of present) delete next[id];
      return { byConversation: next };
    }),
}));

/** Narrow selector: re-renders the pane only when this conversation's edit state changes. */
export function useConversationEditingSession(
  conversationId: string | null,
): EditingSession | null {
  return useEditingStore(
    (state) => (conversationId ? (state.byConversation[conversationId] ?? null) : null),
  );
}
