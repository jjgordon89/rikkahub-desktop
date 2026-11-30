import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import i18n from "~/i18n";
import api from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import type { DisplaySetting } from "~/types";

export type ThemeMode = "dark" | "light" | "system";
export type Theme = ThemeMode;

// data-theme values for all built-in preset themes. When adding one: add :root[data-theme="..."] /
// :root.dark[data-theme="..."] blocks in app.css, register here, and add to COLOR_THEME_OPTIONS in conversation-sidebar.
export const BUILTIN_COLOR_THEMES: readonly string[] = [
  "default",
  "mono",
  "claude",
  "claude-plus",
  "vermillion",
  "amber-mono",
  "mx-brutalist",
  "tiesen",
  "vescrow",
];

// colorTheme is a built-in theme name (default/claude/mono) or a user theme id ("user-xxx"), hence string.
export type ColorTheme = string;

export type CustomThemeCss = {
  light: string;
  dark: string;
};

// A user-defined theme. id doubles as the data-theme value for CSS scoping so multiple
// custom themes can coexist without interfering; only the selected one takes effect.
export type UserTheme = {
  id: string;
  name: string;
  css: CustomThemeCss;
};

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: ThemeMode;
  defaultColorTheme?: ColorTheme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: ThemeMode;
  setTheme: (theme: ThemeMode) => void;
  colorTheme: ColorTheme;
  setColorTheme: (theme: ColorTheme) => void;
  userThemes: UserTheme[];
  addUserTheme: (data: { name: string; css: CustomThemeCss }) => UserTheme;
  updateUserTheme: (id: string, patch: { name?: string; css?: CustomThemeCss }) => void;
  deleteUserTheme: (id: string) => void;
};

const initialState: ThemeProviderState = {
  theme: "system",
  colorTheme: "default",
  userThemes: [],
  setTheme: () => null,
  setColorTheme: () => null,
  addUserTheme: () => ({ id: "", name: "", css: { light: "", dark: "" } }),
  updateUserTheme: () => null,
  deleteUserTheme: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);

const COLOR_THEME_STORAGE_SUFFIX = "-color";
const USER_THEMES_STORAGE_SUFFIX = "-user-themes";
const LEGACY_CUSTOM_LIGHT_SUFFIX = "-custom-light";
const LEGACY_CUSTOM_DARK_SUFFIX = "-custom-dark";
const CUSTOM_THEME_STYLE_ID = "rikkahub-custom-theme";

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark" || value === "system";
}

function generateUserThemeId(): string {
  return `user-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function removeBlacklistedCss(value: string): string {
  return value
    .replace(/@theme\s+inline\s*\{[\s\S]*?\}/g, "")
    .replace(/(^|\n)\s*body\s*\{[\s\S]*?\}/g, "")
    .trim();
}

// Scope user CSS under :root[data-theme="<id>"] / :root.dark[data-theme="<id>"] so it only
// applies when that theme is active and never leaks into other themes.
function scopeCssForTheme(value: string, dataThemeId: string, mode: "light" | "dark"): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  const filtered = removeBlacklistedCss(trimmed);
  if (!filtered) return "";
  const scopeAttr = `[data-theme="${dataThemeId}"]`;

  if (mode === "light") {
    const scoped = filtered.replace(
      /(^|\n)\s*:root(?!\.dark)(?!\[data-theme=)\s*\{/g,
      `$1:root${scopeAttr} {`,
    );
    if (/:root\[data-theme=/.test(scoped)) return scoped;
    return `:root${scopeAttr} {\n${filtered}\n}`;
  }

  const scopedDarkRoot = filtered.replace(
    /(^|\n)\s*:root\.dark(?!\[data-theme=)\s*\{/g,
    `$1:root.dark${scopeAttr} {`,
  );
  const scoped = scopedDarkRoot.replace(
    /(^|\n)\s*\.dark(?![a-zA-Z0-9_-])\s*\{/g,
    `$1:root.dark${scopeAttr} {`,
  );
  if (/:root\.dark\[data-theme=/.test(scoped)) return scoped;
  return `:root.dark${scopeAttr} {\n${filtered}\n}`;
}

// ─── Persistence (Topic 8: reset/forget audit) ───────────────────────────
// Authoritative theme storage moved from localStorage to backend settings.displaySetting (PC-only keys,
// stripped on Android export — see pc-server/backup/export.ts pcOnlyDisplayFields).
// Reason: Tauri window origin is http://localhost:<port>, so changing ports isolated localStorage and lost themes.
// First-frame sync init comes from the settings mirror (lib/settings-mirror.ts), then reconciles with
// authoritative snapshots; legacy localStorage data is uploaded once and cleared.

type ThemePrefs = {
  mode: ThemeMode;
  colorTheme: ColorTheme;
  userThemes: UserTheme[];
};

function sanitizeUserThemes(raw: unknown): UserTheme[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.filter(
    (item): item is UserTheme =>
      !!item &&
      typeof item.id === "string" &&
      typeof item.name === "string" &&
      typeof item.css === "object" &&
      item.css !== null &&
      typeof item.css.light === "string" &&
      typeof item.css.dark === "string",
  );
}

// Normalize colorTheme: handle removed built-in themes, legacy "custom", and dangling user theme IDs.
function resolveColorTheme(stored: unknown, userThemes: UserTheme[], fallback: ColorTheme): ColorTheme {
  if (typeof stored !== "string" || !stored) return fallback;
  // Legacy fixed slot "custom" -> map to the first migrated user theme
  if (stored === "custom") return userThemes[0]?.id ?? fallback;
  // Removed built-in theme
  if (stored === "t3-chat" || stored === "bubblegum") return fallback;
  // Dangling reference to a nonexistent user theme
  if (stored.startsWith("user-")) {
    return userThemes.some((u) => u.id === stored) ? stored : fallback;
  }
  return BUILTIN_COLOR_THEMES.includes(stored) ? stored : fallback;
}

/** Returns theme prefs only if any of the 3 keys exist in displaySetting; all missing = no backend record yet (triggers migration). */
function prefsFromDisplaySetting(
  ds: DisplaySetting | undefined,
  defaults: { mode: ThemeMode; colorTheme: ColorTheme },
): ThemePrefs | null {
  if (!ds) return null;
  if (!("themeMode" in ds) && !("colorTheme" in ds) && !("userThemes" in ds)) return null;
  const userThemes = sanitizeUserThemes(ds.userThemes) ?? [];
  return {
    mode: isThemeMode(ds.themeMode) ? ds.themeMode : defaults.mode,
    colorTheme: resolveColorTheme(ds.colorTheme, userThemes, defaults.colorTheme),
    userThemes,
  };
}

// ─── Legacy localStorage reads (first-frame fallback & one-time migration only) ───
function readLegacyUserThemes(storageKey: string): UserTheme[] {
  const raw = localStorage.getItem(`${storageKey}${USER_THEMES_STORAGE_SUFFIX}`);
  if (raw) {
    try {
      const parsed = sanitizeUserThemes(JSON.parse(raw));
      if (parsed) return parsed;
    } catch {
      // fall through to legacy single-slot migration
    }
  }
  // Even older single-slot custom data -> a user theme named "Custom" (mapped on read, not written back)
  const legacyLight = localStorage.getItem(`${storageKey}${LEGACY_CUSTOM_LIGHT_SUFFIX}`);
  const legacyDark = localStorage.getItem(`${storageKey}${LEGACY_CUSTOM_DARK_SUFFIX}`);
  if ((legacyLight && legacyLight.trim()) || (legacyDark && legacyDark.trim())) {
    return [
      {
        id: generateUserThemeId(),
        name: i18n.t("common:theme.custom"),
        css: { light: legacyLight ?? "", dark: legacyDark ?? "" },
      },
    ];
  }
  return [];
}

function readLegacyPrefs(
  storageKey: string,
  defaults: { mode: ThemeMode; colorTheme: ColorTheme },
): ThemePrefs | null {
  if (typeof localStorage === "undefined") return null;
  const modeRaw = localStorage.getItem(storageKey);
  const colorRaw = localStorage.getItem(`${storageKey}${COLOR_THEME_STORAGE_SUFFIX}`);
  const userThemes = readLegacyUserThemes(storageKey);
  if (!isThemeMode(modeRaw) && !colorRaw && userThemes.length === 0) return null;
  return {
    mode: isThemeMode(modeRaw) ? modeRaw : defaults.mode,
    colorTheme: resolveColorTheme(colorRaw, userThemes, defaults.colorTheme),
    userThemes,
  };
}

function clearLegacyPrefs(storageKey: string): void {
  for (const key of [
    storageKey,
    `${storageKey}${COLOR_THEME_STORAGE_SUFFIX}`,
    `${storageKey}${USER_THEMES_STORAGE_SUFFIX}`,
    `${storageKey}${LEGACY_CUSTOM_LIGHT_SUFFIX}`,
    `${storageKey}${LEGACY_CUSTOM_DARK_SUFFIX}`,
  ]) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* Private mode etc.: harmless if clearing fails, migration just runs GET again next time */
    }
  }
}

/** Optimistically update store (persisting settings mirror) and POST to backend; silent on failure.
 *  Returns whether POST succeeded: regular UI doesn't care, but one-time migration (A3) requires confirmation before clearing legacy keys. */
async function persistDisplayPatch(patch: Partial<DisplaySetting>): Promise<boolean> {
  const store = useSettingsStore.getState();
  const current = store.settings;
  if (current) {
    store.setSettings({ ...current, displaySetting: { ...current.displaySetting, ...patch } });
  }
  try {
    await api.post<{ status: string }>("settings/display", patch);
    return true;
  } catch {
    /* Offline/restart window: local state already applied, skip this persist */
    return false;
  }
}

export function ThemeProvider({
  children,
  defaultTheme = "system",
  defaultColorTheme = "default",
  storageKey = "vite-ui-theme",
  ...props
}: ThemeProviderProps) {
  // First-frame resolution order: settings mirror (last session's authoritative value) -> legacy localStorage -> built-in default.
  const [prefs, setPrefs] = useState<ThemePrefs>(() => {
    const defaults = { mode: defaultTheme, colorTheme: defaultColorTheme };
    return (
      prefsFromDisplaySetting(useSettingsStore.getState().settings?.displaySetting, defaults) ??
      readLegacyPrefs(storageKey, defaults) ?? { ...defaults, userThemes: [] }
    );
  });
  const { mode: theme, colorTheme, userThemes } = prefs;

  // Follow authoritative snapshots (or edits from other windows). Our own optimistic writes are equal no-ops here.
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  useEffect(() => {
    const next = prefsFromDisplaySetting(displaySetting, { mode: defaultTheme, colorTheme: defaultColorTheme });
    if (!next) return;
    setPrefs((prev) =>
      prev.mode === next.mode &&
      prev.colorTheme === next.colorTheme &&
      JSON.stringify(prev.userThemes) === JSON.stringify(next.userThemes)
        ? prev
        : next,
    );
  }, [displaySetting, defaultTheme, defaultColorTheme]);

  // One-time migration: if legacy data is still in localStorage, upload missing keys to backend then clear legacy keys.
  // Uses a direct GET from the server rather than the potentially stale store mirror.
  useEffect(() => {
    const legacy = readLegacyPrefs(storageKey, { mode: defaultTheme, colorTheme: defaultColorTheme });
    if (!legacy) return;
    let cancelled = false;
    void (async () => {
      try {
        const fresh = await api.get<{ displaySetting?: DisplaySetting }>("settings");
        if (cancelled) return;
        // Backfill per key: user may have already edited one key before migration finished; checking as a whole would drop the others.
        const ds = fresh.displaySetting ?? ({} as DisplaySetting);
        // D14: if the user edited a key while GET was in flight (optimistically written to store mirror),
        // don't overwrite it with legacy data — only backfill keys missing from both backend and local mirror.
        const mirror = useSettingsStore.getState().settings?.displaySetting ?? ({} as DisplaySetting);
        const has = (key: keyof DisplaySetting) => key in ds || key in mirror;
        const patch: Partial<DisplaySetting> = {};
        if (!has("themeMode")) patch.themeMode = legacy.mode;
        if (!has("colorTheme")) patch.colorTheme = legacy.colorTheme;
        if (!has("userThemes")) patch.userThemes = legacy.userThemes;
        // A3: legacy keys are the only retry source if POST fails — wait for POST confirmation before clearing them.
        if (Object.keys(patch).length > 0) {
          const persisted = await persistDisplayPatch(patch);
          if (!persisted || cancelled) return; // Keep legacy keys and retry migration on next launch
        }
        // First-frame init already resolved mirror -> legacy localStorage; backend keys are synced by the snapshot effect.
        clearLegacyPrefs(storageKey);
      } catch {
        /* Network/backend not ready: keep legacy keys and retry migration next launch */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [storageKey, defaultTheme, defaultColorTheme]);

  useEffect(() => {
    const root = window.document.documentElement;
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

    const applyMode = (mode: ThemeMode) => {
      root.classList.remove("light", "dark");
      const resolved = mode === "system" ? (mediaQuery.matches ? "dark" : "light") : mode;
      root.classList.add(resolved);
      // [Pre-paint write] Persist resolved light/dark mode for root.tsx <head> inline script
      // to replay before first paint, preventing white flash on cold start in dark mode.
      try {
        localStorage.setItem("rikkahub.prepaint.theme.v1", resolved);
      } catch {
        /* Quota/private mode: missing key degrades to default light first frame */
      }
    };

    applyMode(theme);

    if (theme !== "system") {
      return;
    }

    const onSystemThemeChange = () => {
      applyMode("system");
    };

    mediaQuery.addEventListener("change", onSystemThemeChange);

    return () => {
      mediaQuery.removeEventListener("change", onSystemThemeChange);
    };
  }, [theme]);

  useEffect(() => {
    const root = window.document.documentElement;
    root.dataset.theme = colorTheme;
  }, [colorTheme]);

  // Inject all user theme CSS into a single <style>, each scoped by its data-theme,
  // so only the active colorTheme applies and switching is instant without re-injection.
  useEffect(() => {
    const blocks = userThemes
      .map((ut) => {
        const light = scopeCssForTheme(ut.css.light, ut.id, "light");
        const dark = scopeCssForTheme(ut.css.dark, ut.id, "dark");
        return [light, dark].filter(Boolean).join("\n\n");
      })
      .filter(Boolean)
      .join("\n\n");

    const existing = document.getElementById(CUSTOM_THEME_STYLE_ID);

    if (!blocks) {
      existing?.remove();
      return;
    }

    const styleElement = existing ?? document.createElement("style");
    styleElement.id = CUSTOM_THEME_STYLE_ID;
    styleElement.textContent = blocks;

    if (!existing) {
      document.head.appendChild(styleElement);
    }
  }, [userThemes]);

  const setTheme = useCallback((next: ThemeMode) => {
    setPrefs((prev) => ({ ...prev, mode: next }));
    void persistDisplayPatch({ themeMode: next });
  }, []);

  const setColorTheme = useCallback((next: ColorTheme) => {
    setPrefs((prev) => ({ ...prev, colorTheme: next }));
    void persistDisplayPatch({ colorTheme: next });
  }, []);

  const addUserTheme = useCallback(
    ({ name, css }: { name: string; css: CustomThemeCss }): UserTheme => {
      const created: UserTheme = {
        id: generateUserThemeId(),
        name: name.trim() || i18n.t("common:theme.unnamed"),
        css,
      };
      const next = [...userThemes, created];
      setPrefs((prev) => ({ ...prev, userThemes: next }));
      void persistDisplayPatch({ userThemes: next });
      return created;
    },
    [userThemes],
  );

  const updateUserTheme = useCallback(
    (id: string, patch: { name?: string; css?: CustomThemeCss }) => {
      const next = userThemes.map((u) =>
        u.id === id
          ? {
              ...u,
              ...patch,
              name: patch.name !== undefined ? patch.name.trim() || u.name : u.name,
            }
          : u,
      );
      setPrefs((prev) => ({ ...prev, userThemes: next }));
      void persistDisplayPatch({ userThemes: next });
    },
    [userThemes],
  );

  const deleteUserTheme = useCallback(
    (id: string) => {
      const next = userThemes.filter((u) => u.id !== id);
      const patch: Partial<DisplaySetting> = { userThemes: next };
      // If the deleted theme was active, fall back to default so the UI isn't stuck on a missing scope
      const nextColor = colorTheme === id ? "default" : colorTheme;
      if (nextColor !== colorTheme) patch.colorTheme = nextColor;
      setPrefs((prev) => ({ ...prev, userThemes: next, colorTheme: nextColor }));
      void persistDisplayPatch(patch);
    },
    [userThemes, colorTheme],
  );

  // Memoize context value with stable handlers to avoid re-rendering all useTheme() consumers on internal state changes.
  const value = useMemo<ThemeProviderState>(
    () => ({
      theme,
      setTheme,
      colorTheme,
      setColorTheme,
      userThemes,
      addUserTheme,
      updateUserTheme,
      deleteUserTheme,
    }),
    [
      theme,
      setTheme,
      colorTheme,
      setColorTheme,
      userThemes,
      addUserTheme,
      updateUserTheme,
      deleteUserTheme,
    ],
  );

  return (
    <ThemeProviderContext.Provider {...props} value={value}>
      {children}
    </ThemeProviderContext.Provider>
  );
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined) throw new Error("useTheme must be used within a ThemeProvider");

  return context;
};
