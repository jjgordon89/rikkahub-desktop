import { describe, expect, test } from "bun:test";

import type { FontEntry } from "~/types/font";
import {
  buildCjkOverrideCss,
  CJK_UNICODE_RANGE,
  composeFontChain,
  entryMatches,
} from "~/lib/font-chain";

describe("composeFontChain", () => {
  test("returns base chain unchanged when no CJK font is set", () => {
    expect(composeFontChain('"Arial", sans-serif', "rk-cjk", false)).toBe('"Arial", sans-serif');
  });
  test("prepends override family when CJK font is set", () => {
    expect(composeFontChain('"Arial", sans-serif', "rk-cjk", true)).toBe(
      '"rk-cjk", "Arial", sans-serif',
    );
  });
  test("returns only override family when base chain is empty", () => {
    expect(composeFontChain("", "rk-cjk", true)).toBe('"rk-cjk"');
  });
  test("returns empty string when both base chain and CJK font are empty", () => {
    expect(composeFontChain("  ", "rk-cjk", false)).toBe("");
  });
});

describe("buildCjkOverrideCss", () => {
  const fileEntry: FontEntry = {
    id: "builtin:noto-serif-sc",
    label: "Noto Serif SC",
    cssName: "Noto Serif SC",
    family: '"Noto Serif SC", serif',
    source: "builtin",
    weights: [
      { fileName: "NotoSerifSC-Regular.ttf", weight: 400, style: "normal", format: "truetype" },
      { fileName: "NotoSerifSC-Bold.ttf", weight: 700, style: "normal", format: "truetype" },
    ],
  };
  const systemEntry: FontEntry = {
    id: "system:KaiTi",
    label: "KaiTi",
    cssName: "KaiTi",
    family: '"KaiTi", system-ui, sans-serif',
    source: "system",
    weights: [],
  };

  test("file font: emits one url rule per weight with unicode-range", () => {
    const css = buildCjkOverrideCss("rk-cjk", fileEntry, fileEntry.family);
    const rules = css.split("\n");
    expect(rules).toHaveLength(2);
    expect(rules[0]).toContain('font-family: "rk-cjk"');
    expect(rules[0]).toContain("/api/fonts/builtin/NotoSerifSC-Regular.ttf");
    expect(rules[0]).toContain("font-weight: 400");
    expect(rules[1]).toContain("font-weight: 700");
    for (const rule of rules) expect(rule).toContain(`unicode-range: ${CJK_UNICODE_RANGE}`);
  });

  test("system font: emits single local rule covering all weights", () => {
    const css = buildCjkOverrideCss("rk-cjk", systemEntry, systemEntry.family);
    expect(css).toContain('src: local("KaiTi")');
    expect(css).toContain("font-weight: 100 900");
    expect(css).toContain(`unicode-range: ${CJK_UNICODE_RANGE}`);
  });

  test("no catalog entry (legacy): extracts concrete font names for local(), skipping generic and var()", () => {
    const css = buildCjkOverrideCss(
      "rk-cjk",
      null,
      '"Source Han Serif", Georgia, serif, system-ui, var(--font-sans)',
    );
    expect(css).toContain('local("Source Han Serif"), local("Georgia")');
    expect(css).not.toContain("serif,");
    expect(css).not.toContain("var(");
  });

  test("generic-only stack: returns empty string", () => {
    expect(buildCjkOverrideCss("rk-cjk", null, "ui-serif, serif")).toBe("");
    expect(buildCjkOverrideCss("rk-cjk", null, "")).toBe("");
  });
});

describe("entryMatches", () => {
  const entry = { id: "system:Arial", label: "Arial Label", legacyLabel: "Old Name", cssName: "Arial" };
  test("matches by id / label / legacyLabel / cssName", () => {
    expect(entryMatches(entry, "system:Arial")).toBe(true);
    expect(entryMatches(entry, "Arial Label")).toBe(true);
    expect(entryMatches(entry, "Old Name")).toBe(true);
    expect(entryMatches(entry, "Arial")).toBe(true);
  });
  test("does not match empty or unrelated values", () => {
    expect(entryMatches(entry, "")).toBe(false);
    expect(entryMatches(entry, "Helvetica")).toBe(false);
  });
});
