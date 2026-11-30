// Font chain composition and CJK unicode-range override (shared by root.tsx and font-picker).
// Injects a synthetic @font-face family restricted to CJK code points at the head of the font chain,
// so CJK glyphs always use the chosen CJK font while Latin glyphs fall through to the base font.
// See font-face-injector.tsx for @font-face injection; this module contains pure helpers.

import type { FontEntry } from "~/types/font";

/** CJK unicode-range: punctuation/kana/bopomofo, Ext A, Unified, Compatibility, vertical & fullwidth forms. */
export const CJK_UNICODE_RANGE =
  "U+2E80-303F, U+3040-33FF, U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+FE30-FE4F, U+FF00-FFEF";

/** Synthetic CJK override family name for UI font (shared by root.tsx and settings preview). */
export const UI_CJK_OVERRIDE_FAMILY = "rikkahub-cjk-ui";
/** Synthetic CJK override family name for chat font. */
export const CHAT_CJK_OVERRIDE_FAMILY = "rikkahub-cjk-chat";

/**
 * Loosely matches a catalog entry against legacy saved values (id, family, cssName, or legacy label).
 * Shared by font-picker and font-face-injector.
 */
export function entryMatches(
  entry: { id: string; label?: string; legacyLabel?: string; cssName?: string },
  value: string,
): boolean {
  if (!value) return false;
  return (
    entry.id === value ||
    (entry.label != null && entry.label === value) ||
    (entry.legacyLabel != null && entry.legacyLabel === value) ||
    (entry.cssName != null && entry.cssName === value)
  );
}

/**
 * Composes the final font-family chain: prepends the synthetic CJK override family if set.
 * Returns empty string when baseChain is empty and no CJK font is set.
 */
export function composeFontChain(
  baseChain: string,
  cjkOverrideFamily: string,
  hasCjk: boolean,
): string {
  const base = baseChain.trim();
  if (!hasCjk) return base;
  if (!base) return `"${cjkOverrideFamily}"`;
  return `"${cjkOverrideFamily}", ${base}`;
}

/** Generic family keywords and var() references that cannot be used in local(). */
const NON_LOCAL_SOURCES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "math",
  "emoji",
  "fangsong",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
]);

/** Extracts concrete font names for local() from a family chain (strips quotes, skips generic/var()). */
function localSourcesFromChain(familyChain: string): string[] {
  return familyChain
    .split(",")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .filter((name) => name && !name.startsWith("var(") && !NON_LOCAL_SOURCES.has(name.toLowerCase()));
}

/**
 * Generates @font-face override rules for the chosen CJK font:
 * - File fonts (builtin/custom): one url() rule per weight (lazy-loaded by browser);
 * - System fonts: single local() rule with font-weight 100 900;
 * - Generic stack fallback: local() list of concrete names, or empty if all generic.
 */
export function buildCjkOverrideCss(
  overrideFamily: string,
  entry: FontEntry | null,
  familyChain: string,
): string {
  if (entry && entry.weights.length > 0) {
    return entry.weights
      .map((w) => {
        const url = `/api/fonts/${entry.source}/${encodeURIComponent(w.fileName)}`;
        const fmt = w.format ? ` format("${w.format}")` : "";
        const styleDecl = w.style === "italic" ? " font-style: italic;" : "";
        return `@font-face { font-family: "${overrideFamily}"; src: url("${url}")${fmt}; font-weight: ${w.weight};${styleDecl} unicode-range: ${CJK_UNICODE_RANGE}; font-display: swap; }`;
      })
      .join("\n");
  }
  const names = entry ? [entry.cssName] : localSourcesFromChain(familyChain);
  if (names.length === 0) return "";
  const src = names.map((name) => `local("${name}")`).join(", ");
  return `@font-face { font-family: "${overrideFamily}"; src: ${src}; font-weight: 100 900; unicode-range: ${CJK_UNICODE_RANGE}; }`;
}
