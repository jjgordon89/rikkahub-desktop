// stores/compress-store.ts — Conversation-scoped global state for compaction tasks.
// Survives route unmounts by storing AbortControllers keyed by conversationId, preserving
// busy-state mutual exclusion and cancellation across SPA navigation. Full page reload aborts the fetch.
import { create } from "zustand";

interface CompressStoreState {
  byConversation: Record<string, AbortController>;
  begin: (conversationId: string, controller: AbortController) => void;
  end: (conversationId: string) => void;
  /** Explicit user cancellation (compaction dialog cancel button). */
  cancel: (conversationId: string) => void;
}

export const useCompressStore = create<CompressStoreState>((set, get) => ({
  byConversation: {},
  begin: (conversationId, controller) =>
    set((state) => ({ byConversation: { ...state.byConversation, [conversationId]: controller } })),
  end: (conversationId) =>
    set((state) => {
      const next = { ...state.byConversation };
      delete next[conversationId];
      return { byConversation: next };
    }),
  cancel: (conversationId) => {
    get().byConversation[conversationId]?.abort();
  },
}));

/** Narrow selector: only re-renders when the current conversation's compaction state changes. */
export function useConversationCompressing(conversationId: string | null): boolean {
  return useCompressStore((state) => Boolean(conversationId && state.byConversation[conversationId]));
}
