import { useEffect } from "react";
import { create } from "zustand";

import { onAppEvent } from "~/services/app-events";
import type { MemorySnapshot } from "~/types";

interface MemoryStoreState {
  snapshot: MemorySnapshot | null;
  setSnapshot: (snapshot: MemorySnapshot | null) => void;
}

/** Memory runtime store: holds the full snapshot pushed via memory SSE (read by Settings > Memory and chat badges). */
export const useMemoryStore = create<MemoryStoreState>((set) => ({
  snapshot: null,
  setSnapshot: (snapshot) => set({ snapshot }),
}));

/** Subscribe to memory events (called once in root) over the shared /api/events channel (services/app-events.ts). */
export function useMemorySubscription() {
  const setSnapshot = useMemoryStore((s) => s.setSnapshot);

  useEffect(() => onAppEvent("memory", setSnapshot), [setSnapshot]);
}
