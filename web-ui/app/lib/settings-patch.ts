// Optimistic settings patch helpers:
// 1. Submit only changed fields (backend shallow-merges settings/display) so an unmounting
//    page's flush cannot overwrite another page's newer save.
// 2. Always patch against the latest store snapshot rather than a stale render closure.
import { toast } from "sonner";

import i18n from "~/i18n";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting, Settings } from "~/types";

/**
 * Patch the latest settings snapshot in the store (no-op if unloaded). Pass a function
 * when the update depends on the current snapshot.
 */
export function patchSettingsLocal(patch: Partial<Settings> | ((settings: Settings) => Partial<Settings>)): void {
  const store = useSettingsStore.getState();
  if (!store.settings) return;
  const next = typeof patch === "function" ? patch(store.settings) : patch;
  store.setSettings({ ...store.settings, ...next });
}

/**
 * Replace an item by id or append if absent. Used for optimistic writes after create/save
 * so an SSE push arriving before the HTTP response does not cause duplicate entries.
 */
export function upsertById<T extends { id?: unknown }>(items: readonly T[], item: T): T[] {
  const id = String(item.id);
  return items.some((existing) => String(existing.id) === id)
    ? items.map((existing) => (String(existing.id) === id ? item : existing))
    : [...items, item];
}

function patchDisplayLocal(patch: Partial<DisplaySetting>): void {
  const settings = useSettingsStore.getState().settings;
  if (settings) patchSettingsLocal({ displaySetting: { ...settings.displaySetting, ...patch } });
}

/**
 * Patch partial displaySetting fields optimistically; on failure, roll back only fields
 * not subsequently modified elsewhere and rethrow.
 */
export async function saveDisplayPatch(patch: Partial<DisplaySetting>): Promise<void> {
  const before = useSettingsStore.getState().settings?.displaySetting;
  patchDisplayLocal(patch);
  try {
    await api.post("settings/display", patch);
  } catch (error) {
    const current = useSettingsStore.getState().settings?.displaySetting;
    if (before && current) {
      const rollback: Partial<DisplaySetting> = {};
      for (const key of Object.keys(patch) as (keyof DisplaySetting)[]) {
        if (current[key] === patch[key]) Object.assign(rollback, { [key]: before[key] });
      }
      patchDisplayLocal(rollback);
    }
    throw error;
  }
}

/** Instant-save helper for toggles/selects: surfaces errors via toast automatically. */
export function patchDisplay(patch: Partial<DisplaySetting>): void {
  saveDisplayPatch(patch).catch((error: unknown) => {
    toast.error(i18n.t("settings:common.save_failed"), {
      description: error instanceof Error ? error.message : undefined,
    });
  });
}
