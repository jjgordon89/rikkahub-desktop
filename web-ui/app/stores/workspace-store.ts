import { create } from "zustand";

import api from "~/services/api";
import type { WorkspaceDto } from "~/types";

interface WorkspaceStoreState {
  workspaces: WorkspaceDto[];
  /** Whether the initial fetch has completed (distinguishes empty list from unloaded). */
  loaded: boolean;
  refresh: () => Promise<void>;
}

let inflight: Promise<void> | null = null;

/** Workspace list store shared by container tabs, creation flow, and permission dropdowns.
 *  Server is authoritative; CRUD calls refresh() after REST without local optimistic forks. */
export const useWorkspaceStore = create<WorkspaceStoreState>((set) => ({
  workspaces: [],
  loaded: false,
  refresh: () => {
    inflight ??= api
      .get<{ workspaces: WorkspaceDto[] }>("workspaces")
      .then((res) => set({ workspaces: res.workspaces, loaded: true }))
      .catch(() => {
        /* Offline/restart window: keep last known list until next refresh */
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  },
}));

export function getWorkspaceById(id: string): WorkspaceDto | undefined {
  return useWorkspaceStore.getState().workspaces.find((workspace) => workspace.id === id);
}
