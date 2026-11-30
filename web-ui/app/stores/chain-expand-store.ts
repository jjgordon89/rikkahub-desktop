import { create } from "zustand";

// User expand/collapse state for chain-of-thought cards (in-memory only; resets to collapsed on restart).
//
// User-owned expand state: keyed by `messageId:stableBlockKey` (lib/message-grouping.ts thinkingBlockKey)
// and written only on user click, so streaming updates or virtualizer remounts never reset user-expanded cards.
//
// Intentionally not pruned: 1 boolean per entry is negligible and preserves reading state across switches.
interface ChainExpandState {
  expandedByKey: Record<string, boolean>;
  setExpanded: (key: string, expanded: boolean) => void;
}

export const useChainExpandStore = create<ChainExpandState>((set) => ({
  expandedByKey: {},
  setExpanded: (key, expanded) =>
    set((state) => ({ expandedByKey: { ...state.expandedByKey, [key]: expanded } })),
}));
