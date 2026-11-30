import * as React from "react";

import { useFontCatalog } from "~/hooks/use-font-catalog";
import {
  buildCjkOverrideCss,
  CHAT_CJK_OVERRIDE_FAMILY,
  entryMatches,
  UI_CJK_OVERRIDE_FAMILY,
} from "~/lib/font-chain";
import { useSettingsStore } from "~/stores/app-store";
import type { FontEntry } from "~/types/font";

// Inject @font-face rules for builtin + custom fonts into <head> (system fonts need none).
// Browsers lazy-load @font-face only when glyphs are rendered, so injecting all costs no bandwidth.
// Invariant: @font-face font-family === server FontEntry.cssName === first item in family chain.

// Multi-weight fonts (e.g. HarmonyOS Sans) share one font-family with per-weight rules.

//
// Also inject synthetic CJK override families (unicode-range limited to CJK; see lib/font-chain.ts)
// placed first in root.tsx font-family chains so CJK uses CJK font and Latin falls through.

export function FontFaceInjector() {
  const { data } = useFontCatalog();
  const displaySetting = useSettingsStore((state) => state.settings?.displaySetting);
  const uiCjkValue = String(displaySetting?.uiFontFamilyCjk ?? "");
  const uiCjkCss = String(displaySetting?.uiFontFamilyCjkCss ?? "");
  const chatCjkValue = String(displaySetting?.chatFontFamilyCjk ?? "");
  const chatCjkCss = String(displaySetting?.chatFontFamilyCjkCss ?? "");

  React.useEffect(() => {
    if (!data) return;
    const entries = [...data.builtin, ...data.custom];
    const rules: string[] = [];
    for (const entry of entries) {
      for (const w of entry.weights) {
        const url = `/api/fonts/${entry.source}/${encodeURIComponent(w.fileName)}`;
        const fmt = w.format ? ` format("${w.format}")` : "";
        const styleDecl = w.style === "italic" ? " font-style: italic;" : "";
        rules.push(
          `@font-face { font-family: "${entry.cssName}"; src: url("${url}")${fmt}; font-weight: ${w.weight};${styleDecl} font-display: swap; }`,
        );
      }
    }

    const allEntries: FontEntry[] = [...data.builtin, ...data.custom, ...data.system];
    const overrides: Array<[string, string, string]> = [
      [UI_CJK_OVERRIDE_FAMILY, uiCjkValue, uiCjkCss],
      [CHAT_CJK_OVERRIDE_FAMILY, chatCjkValue, chatCjkCss],
    ];
    for (const [family, value, css] of overrides) {
      if (!value.trim() && !css.trim()) continue;
      const entry = allEntries.find((e) => entryMatches(e, value)) ?? null;
      const rule = buildCjkOverrideCss(family, entry, css);
      if (rule) rules.push(rule);
    }

    let style = document.getElementById("rikkahub-font-faces") as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement("style");
      style.id = "rikkahub-font-faces";
      document.head.appendChild(style);
    }
    style.textContent = rules.join("\n");
  }, [data, uiCjkValue, uiCjkCss, chatCjkValue, chatCjkCss]);
  return null;
}
