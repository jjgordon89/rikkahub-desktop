// settings-nav.test.ts — Nav helpers, legacy deep-link mapping, and nav/registry/i18n consistency.
import { describe, expect, test } from "bun:test";

import enSettings from "~/locales/en-US/settings.json";
import {
  SETTINGS_NAV,
  resolveSettingsLocation,
  resolveSettingsSub,
  settingsPageKey,
  settingsSubItems,
} from "~/components/settings/settings-nav";
import { SETTINGS_PAGES } from "~/components/settings/settings-registry";

function allPageKeys(): string[] {
  return SETTINGS_NAV.flatMap((item) => {
    const subs = settingsSubItems(item.id);
    return subs.length > 0 ? subs.map((sub) => `${item.id}/${sub.id}`) : [item.id];
  });
}

describe("page keys", () => {
  test("nav-derived page keys match registry keys exactly", () => {
    expect(Object.keys(SETTINGS_PAGES).sort()).toEqual(allPageKeys().sort());
  });

  test("top-level section ids and nested sub-item ids are unique", () => {
    const ids = SETTINGS_NAV.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of SETTINGS_NAV) {
      const subIds = settingsSubItems(item.id).map((sub) => sub.id);
      expect(new Set(subIds).size).toBe(subIds.length);
    }
  });

  test("settingsPageKey fills in missing or invalid sub-keys", () => {
    expect(settingsPageKey("network", "port")).toBe("network/port");
    expect(settingsPageKey("network", null)).toBe("network/search");
    expect(settingsPageKey("network", "tts")).toBe("network/search");
    expect(settingsPageKey("memory", "anything")).toBe("memory");
  });
});

describe("resolveSettingsSub", () => {
  test("keeps valid sub, falls back to first for invalid/missing, null when none", () => {
    expect(resolveSettingsSub("speech", "asr")).toBe("asr");
    expect(resolveSettingsSub("speech", "nope")).toBe("tts");
    expect(resolveSettingsSub("speech", undefined)).toBe("tts");
    expect(resolveSettingsSub("about", "asr")).toBeNull();
  });
});

describe("resolveSettingsLocation", () => {
  test("parses new format; sets sub to null if it does not belong to section", () => {
    expect(resolveSettingsLocation("?section=data&sub=server")).toEqual({ section: "data", sub: "server" });
    expect(resolveSettingsLocation("?section=data&sub=asr")).toEqual({ section: "data", sub: null });
    expect(resolveSettingsLocation("?section=memory")).toEqual({ section: "memory", sub: null });
  });

  test("returns null for missing or unknown section", () => {
    expect(resolveSettingsLocation("")).toBeNull();
    expect(resolveSettingsLocation("?providerId=x")).toBeNull();
    expect(resolveSettingsLocation("?section=bogus")).toBeNull();
  });

  test("maps legacy section ids to new locations", () => {
    expect(resolveSettingsLocation("?section=providers&providerId=p")).toEqual({ section: "models", sub: "providers" });
    expect(resolveSettingsLocation("?section=search")).toEqual({ section: "network", sub: "search" });
    expect(resolveSettingsLocation("?section=proxy")).toEqual({ section: "network", sub: "proxy" });
    expect(resolveSettingsLocation("?section=logs")).toEqual({ section: "stats", sub: "logs" });
    // Legacy "models" shares name with new section; uses default/remembered sub.
    expect(resolveSettingsLocation("?section=models")).toEqual({ section: "models", sub: null });
    expect(resolveSettingsLocation("?section=stats")).toEqual({ section: "stats", sub: null });
  });

  test("maps legacy mcp section tabs to extensions sub-pages", () => {
    expect(resolveSettingsLocation("?section=mcp&tab=mcp")).toEqual({ section: "extensions", sub: "mcp" });
    expect(resolveSettingsLocation("?section=mcp&tab=skills")).toEqual({ section: "extensions", sub: "skills" });
    expect(resolveSettingsLocation("?section=mcp&tab=quick")).toEqual({ section: "extensions", sub: "quick" });
    expect(resolveSettingsLocation("?section=mcp&tab=mode")).toEqual({ section: "extensions", sub: "injection" });
    expect(resolveSettingsLocation("?section=mcp&tab=lorebook")).toEqual({ section: "extensions", sub: "injection" });
    expect(resolveSettingsLocation("?section=mcp")).toEqual({ section: "extensions", sub: null });
  });
});

describe("nav i18n labels", () => {
  // Verify every nav key exists in locale files so raw keys never leak to UI.
  const lookup = (bundle: unknown, labelKey: string) =>
    labelKey
      .replace(/^settings:/, "")
      .split(".")
      .reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], bundle);

  const labelKeys = SETTINGS_NAV.flatMap((item) => [
    item.labelKey,
    ...settingsSubItems(item.id).map((sub) => sub.labelKey),
  ]);

  for (const [locale, bundle] of [["en-US", enSettings]] as const) {
    test(`${locale} covers all section and sub-item labels`, () => {
      const missing = labelKeys.filter((key) => typeof lookup(bundle, key) !== "string");
      expect(missing).toEqual([]);
    });
  }
});
