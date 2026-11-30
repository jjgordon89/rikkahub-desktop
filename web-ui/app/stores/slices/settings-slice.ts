import type { StateCreator } from "zustand";

import { readSettingsMirror, writeSettingsMirror } from "~/lib/settings-mirror";
import type { AppStoreState, SettingsSlice } from "~/stores/slices/types";

export const createSettingsSlice: StateCreator<AppStoreState, [], [], SettingsSlice> = (set) => ({
  // Group-A fix: seed initial state synchronously from local mirror for flicker-free first paint;
  // server SSE snapshot overwrites via setSettings (server is always authoritative).
  // See lib/settings-mirror.ts header comments for invariants.
  settings: readSettingsMirror(),
  setSettings: (settings) => {
    // Write-through: setSettings is the single write point, keeping the local mirror in sync
    // with the last known authoritative value. Mirror never writes back to server.
    writeSettingsMirror(settings);
    set({ settings });
  },
});
