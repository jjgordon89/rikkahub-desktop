// Regression guard keeping cn() in sync with custom @theme scales in app.css.
// Unregistered --text-*/--shadow-* tokens get misclassified as colors by tailwind-merge and dropped.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { cn } from "~/lib/utils";

const APP_CSS = join(import.meta.dir, "..", "app.css");
const UTILS_TS = join(import.meta.dir, "..", "lib", "utils.ts");

/** Body of `@theme inline { ... }` in app.css (where custom scales are declared). */
function readThemeBlock(): string {
  const css = readFileSync(APP_CSS, "utf8");
  const start = css.indexOf("@theme inline {");
  expect(start).toBeGreaterThan(-1);
  const end = css.indexOf("\n}", start);
  expect(end).toBeGreaterThan(start);
  return css.slice(start, end);
}

/** Set of `<key>` names for `--<ns>-<key>` in @theme (e.g. ns=text -> micro/mini/compact). */
function themeKeys(ns: string): string[] {
  const keys = new Set<string>();
  for (const m of readThemeBlock().matchAll(new RegExp(`^\\s*--${ns}-([a-z0-9-]+)\\s*:`, "gm"))) {
    keys.add(m[1]!);
  }
  return [...keys].sort();
}

/** Registered keys for a namespace in cn()'s extendTailwindMerge config. */
function registeredKeys(ns: string): string[] {
  const src = readFileSync(UTILS_TS, "utf8");
  const m = src.match(new RegExp(`${ns}:\\s*\\[([^\\]]*)\\]`));
  if (!m) return [];
  return [...m[1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!).sort();
}

/** Built-in Tailwind keys that do not need registration. */
const BUILTIN = {
  text: new Set(["xs", "sm", "base", "lg", "xl", "2xl", "3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]),
  shadow: new Set(["2xs", "xs", "sm", "md", "lg", "xl", "2xl", "none", "inner"]),
};

describe("cn preserves custom font-size scales", () => {
  // Real-world class strings combining custom font-size tokens with text color classes.
  test.each([
    ["top-level tab", "text-compact font-medium text-[var(--ds-text-primary)]", "text-compact"],
    ["sub-tab", "text-compact bg-[var(--ds-on-surface)] text-[var(--ds-text-primary)]", "text-compact"],
    ["model selector", "text-compact font-medium text-[var(--ds-icon)]", "text-compact"],
    ["Select trigger", "px-[10px] py-2 text-compact text-[var(--ds-text-primary)]", "text-compact"],
    ["timestamp", "text-mini text-muted-foreground", "text-mini"],
    ["badge", "text-micro font-medium text-warning", "text-micro"],
  ])("%s font-size token is not dropped as a color", (_name, input, expected) => {
    expect(cn(input)).toContain(expected);
  });

  test("coexists when color appears before font-size", () => {
    const out = cn("text-muted-foreground text-micro");
    expect(out).toContain("text-micro");
    expect(out).toContain("text-muted-foreground");
  });

  test("still overridden by a later font-size class", () => {
    expect(cn("text-compact text-base")).toBe("text-base");
    expect(cn("text-sm text-mini")).toBe("text-mini");
  });

  test("custom shadow scales deduplicate properly", () => {
    expect(cn("shadow-card shadow-none")).toBe("shadow-none");
    expect(cn("shadow-card hover:shadow-elevated")).toBe("shadow-card hover:shadow-elevated");
  });
});

describe("all custom @theme scales in app.css are registered in cn", () => {
  test.each([["text"], ["shadow"]])("--%s-* has no missing registrations", (ns) => {
    const custom = themeKeys(ns).filter((k) => !BUILTIN[ns as "text" | "shadow"].has(k));
    expect(registeredKeys(ns)).toEqual(custom);
  });
});
