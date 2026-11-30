// Topic 1 Group-A flicker fix: local read-only settings mirror (stale-while-revalidate).
//
// Seeds store initial value synchronously from last session so first frame renders real
// avatar/nickname/assistant/model before the async /api/events SSE snapshot arrives.

//
// [Invariants — read before changing]
// 1. Read-only cache: server snapshot is authoritative; never write mirror back to server.
// 2. Store full Settings verbatim (never strip fields): settings page edits from store,
//    so a partial mirror saved before snapshot arrival would cause data loss (e.g. wiped API keys).

// 3. Security: desktop WebView localStorage has same host permissions as state.json;
//    web mode localStorage already holds auth token, so no expanded attack surface.

// 4. Multi-tab staleness: another tab's edits may briefly appear stale until SSE snapshot (~100ms).

import type { Settings } from "~/types";

const SETTINGS_MIRROR_KEY = "rikkahub.settings.mirror.v1";

export function readSettingsMirror(): Settings | null {
  // SPA build evaluates modules in Node where localStorage is unavailable.
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(SETTINGS_MIRROR_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    // Lightweight shape check to reject corrupt/legacy data; authoritative snapshot overwrites shortly.
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Array.isArray((parsed as Settings).assistants) ||
      !Array.isArray((parsed as Settings).providers)
    ) {
      return null;
    }
    return parsed as Settings;
  } catch {
    return null;
  }
}

export function writeSettingsMirror(settings: Settings): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(SETTINGS_MIRROR_KEY, JSON.stringify(settings));
  } catch {
    // Quota/private mode: best-effort cache, fail silently.
  }
}
