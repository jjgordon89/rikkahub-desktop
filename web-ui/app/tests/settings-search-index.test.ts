// settings-search-index.test.ts — Completeness (full-coverage lock) and scoring order for settings search index.
//
// Full-coverage lock: scans settings component source for static label=/title= props on SettingsRow /
// SettingsSwitchRow / SettingsField / SettingsGroup; each must be indexed or explicitly listed in NOT_SEARCHABLE.
// Table-driven rows (toggles, hotkeys, default models) are registered manually and guarded by a reverse check.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import enSettings from "~/locales/en-US/settings.json";
import { SETTINGS_NAV, resolveSettingsSub, settingsSubItems } from "~/components/settings/settings-nav";
import { SETTINGS_SEARCH_INDEX, searchSettings } from "~/components/settings/settings-search-index";

const COMPONENTS = join(import.meta.dir, "..", "components");

/** Static setting row titles intentionally excluded from the search index, with reasons. */
const NOT_SEARCHABLE: Record<string, string> = {
  "settings:mcp.name": "Lorebook entry name field: sub-entity field in a list, cannot scroll to a specific entry",
  "settings:mcp.constant_active": "Lorebook entry field (same as above)",
  "settings:mcp.keywords_label": "Lorebook entry field (same as above)",
  "settings:mcp.scan_depth": "Lorebook entry field (same as above)",
  "settings:mcp.use_regex": "Lorebook entry field (same as above)",
  "settings:mcp.case_sensitive": "Lorebook entry field (same as above)",
  "settings:mcp.lorebook.desc": "Lorebook description: user content field, not a setting",
  "settings:mcp.entries_count": "Lorebook entry list count header with dynamic number",
  "settings:mcp.quick.content": "Quick phrase body: user content field",
  "settings:mcp.enabled": "Generic 'Enabled' toggle in pattern injection advanced section; same toggle is already visible in header",
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".tsx"))
    .map((name) => join(dir, name));
}

const SCANNED_FILES = [...sourceFiles(join(COMPONENTS, "settings")), ...sourceFiles(join(COMPONENTS, "memory"))];

/** Find the closing `>` of a JSX opening tag (skipping `{...}` expressions and strings). */
function tagEnd(source: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) return i;
  }
  return source.length;
}

/** Extract only top-level label= / title= props (ignores button titles nested inside control={...}). */
function topLevelTitle(head: string): string | null {
  let depth = 0;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (depth === 0 && /\s/.test(ch)) {
      const rest = head.slice(i + 1);
      const keyed = /^(?:label|title)=\{t\("([^"]+)"/.exec(rest);
      if (keyed) return keyed[1];
      const literal = /^(?:label|title)="([^"]+)"/.exec(rest);
      if (literal) return literal[1];
    }
  }
  return null;
}

function scanStaticTitles(): Map<string, string> {
  const found = new Map<string, string>();
  const tag = /<(SettingsRow|SettingsSwitchRow|SettingsField|SettingsGroup)\b/g;
  for (const file of SCANNED_FILES) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(tag)) {
      const start = match.index! + match[0].length;
      const title = topLevelTitle(source.slice(start, tagEnd(source, start)));
      if (title) found.set(title, file);
    }
  }
  return found;
}

function lookup(locale: unknown, key: string): unknown {
  const path = key.replace(/^settings:/, "").split(".");
  return path.reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale);
}

const enT = (key: string) => {
  const value = lookup(enSettings, key);
  return typeof value === "string" ? value : key;
};

describe("index entry validity", () => {
  test("valid section/sub: sections with subsections require a valid sub; others omit sub", () => {
    for (const entry of SETTINGS_SEARCH_INDEX) {
      const subs = settingsSubItems(entry.section);
      if (subs.length === 0) expect(entry.sub).toBeUndefined();
      else expect(resolveSettingsSub(entry.section, entry.sub)).toBe(entry.sub!);
    }
  });

  test("title, keyword, and tab keys exist in en-US", () => {
    for (const entry of SETTINGS_SEARCH_INDEX) {
      expect(Boolean(entry.titleKey) !== Boolean(entry.label)).toBe(true);
      for (const key of [entry.titleKey, entry.keywordsKey, entry.tabKey]) {
        if (!key) continue;
        expect(typeof lookup(enSettings, key), `missing in en-US: ${key}`).toBe("string");
      }
    }
  });

  test("no duplicate titles within the same page", () => {
    const seen = new Set<string>();
    for (const entry of SETTINGS_SEARCH_INDEX) {
      const id = `${entry.section}/${entry.sub ?? ""}:${entry.titleKey ?? entry.label}:${entry.page ? "page" : "row"}`;
      expect(seen.has(id), id).toBe(false);
      seen.add(id);
    }
  });

  test("every page has a page-level entry", () => {
    const pages = new Set(
      SETTINGS_SEARCH_INDEX.filter((entry) => entry.page).map((entry) => `${entry.section}/${entry.sub ?? ""}`),
    );
    for (const item of SETTINGS_NAV) {
      const subs = settingsSubItems(item.id);
      for (const sub of subs.length > 0 ? subs.map((s) => s.id) : [""]) {
        expect(pages.has(`${item.id}/${sub}`), `${item.id}/${sub}`).toBe(true);
      }
    }
  });
});

describe("full-coverage lock", () => {
  const scanned = scanStaticTitles();
  const indexed = new Set(SETTINGS_SEARCH_INDEX.map((entry) => entry.titleKey ?? entry.label));

  test("scanner itself works (prevents silent false-green if regex breaks)", () => {
    expect(scanned.size).toBeGreaterThan(80);
    expect(scanned.has("settings:proxy.mode")).toBe(true);
    expect(scanned.has("API Key")).toBe(true);
    // Button title nested inside control={...} is not a setting row title.
    expect(scanned.has("settings:models.edit_prompt")).toBe(false);
  });

  test("every static setting row title is indexed or explicitly excluded", () => {
    const missing = [...scanned.keys()].filter((title) => !indexed.has(title) && !(title in NOT_SEARCHABLE));
    expect(missing, `not registered in settings-search-index.ts:\n${missing.join("\n")}`).toEqual([]);
  });

  test("exclusion list has no stale entries and does not overlap index", () => {
    for (const key of Object.keys(NOT_SEARCHABLE)) {
      expect(scanned.has(key), `${key} no longer exists in source; remove from NOT_SEARCHABLE`).toBe(true);
      expect(indexed.has(key), `${key} is both indexed and excluded`).toBe(false);
    }
  });

  test("index does not reference deleted copy (reverse check for table-driven rows)", () => {
    const source = sourceFiles(COMPONENTS)
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    for (const entry of SETTINGS_SEARCH_INDEX) {
      if (entry.page) continue;
      if (entry.label) {
        expect(source.includes(`"${entry.label}"`), entry.label).toBe(true);
        continue;
      }
      const key = entry.titleKey!;
      const used =
        source.includes(`"${key}"`) ||
        // Local tools table registers prefixes and appends `.title` at render; hotkeys append action name.
        (key.endsWith(".title") && source.includes(`"${key.slice(0, -".title".length)}"`)) ||
        (key.startsWith("settings:hotkeys.actions.") && source.includes("settings:hotkeys.actions.${action}"));
      expect(used, `${key} no longer exists in component source`).toBe(true);
    }
  });
});

describe("scoring", () => {
  test("empty query returns empty", () => {
    expect(searchSettings("", enT)).toEqual([]);
    expect(searchSettings("   ", enT)).toEqual([]);
  });

  test("results are sorted by score descending", () => {
    const results = searchSettings("proxy", enT);
    expect(results.length).toBeGreaterThan(3);
    for (let i = 1; i < results.length; i++) expect(results[i - 1].score).toBeGreaterThanOrEqual(results[i].score);
  });

  test("exact title > prefix > substring", () => {
    const results = searchSettings("proxy", enT);
    expect(results[0]).toMatchObject({ title: "Proxy", score: 4 }); // Page "Proxy"
    expect(results.find((r) => r.title === "Proxy mode")?.score).toBe(3);
    expect(results.find((r) => r.title === "Current proxy")?.score).toBe(2);
  });

  test("breadcrumb match ranks below title match", () => {
    const results = searchSettings("memory", enT);
    const byBreadcrumb = results.find((r) => r.title === "AI write strategy");
    expect(byBreadcrumb?.score).toBe(1);
    expect(results[0].score).toBeGreaterThan(1);
  });

  test("keyword fallback is case-insensitive", () => {
    const results = searchSettings("vPn", enT);
    expect(results.map((r) => r.title)).toContain("Proxy");
    expect(results.every((r) => r.score === 0.5)).toBe(true);
  });

  test("advanced entries include breadcrumb suffix; top-level pages without subsections omit breadcrumb", () => {
    const temperature = searchSettings("temperature", enT)[0];
    expect(temperature.title).toBe("Temperature");
    expect(temperature.breadcrumb).toBe("Assistants · Advanced settings");
    expect(searchSettings("about", enT)[0]).toMatchObject({ title: "About", breadcrumb: "" });
  });
});
