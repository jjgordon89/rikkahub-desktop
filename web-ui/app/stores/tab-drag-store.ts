import { create } from "zustand";

import type { ContainerKey } from "~/stores/container-tabs-store";

// Transient tab-drag payload: HTML5 DnD dataTransfer is unreadable during dragover,
// so we keep the dragged item in memory for drop-zone highlighting and drop handling.
// Shared by level-2 (conversation tab, scoped to source container) and level-1 (container tab).
export type TabDragPayload =
  | { kind: "conversation"; conversationId: string; container: ContainerKey }
  | { kind: "container"; container: ContainerKey };

interface TabDragState {
  dragging: TabDragPayload | null;
  setDragging: (payload: TabDragPayload | null) => void;
}

export const useTabDragStore = create<TabDragState>((set) => ({
  dragging: null,
  setDragging: (payload) => set({ dragging: payload }),
}));
