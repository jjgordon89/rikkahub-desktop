import { useEffect } from "react";

import { onAppEvent } from "~/services/app-events";
import { useSettingsStore } from "~/stores/app-store";

/**
 * Subscribe to settings events once at root via shared /api/events SSE stream
 * (delivers full snapshot on connect and reconnect).
 */
export function useSettingsSubscription() {
  const setSettings = useSettingsStore((state) => state.setSettings);

  useEffect(() => onAppEvent("settings", setSettings), [setSettings]);
}
