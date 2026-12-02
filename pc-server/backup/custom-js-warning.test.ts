// N-5 custom_js import warning unit tests.
// Contract: warn only on newly added or script-modified custom_js services.
import { describe, expect, test } from "bun:test";

import { customJsImportWarning, customJsScriptSignatures, quarantineImportedCustomJs } from "./import";

const service = (id: string, script: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "custom_js",
  name: `Service-${id}`,
  searchScript: script,
  ...extra,
});

describe("customJsScriptSignatures", () => {
  test("collects only custom_js services with searchScript or scrapeScript", () => {
    const signatures = customJsScriptSignatures({
      searchServices: [
        service("a", "return []"),
        { id: "b", type: "custom_js", name: "EmptyShell" },
        { id: "c", type: "custom_js", scrapeScript: "return {}" },
        { id: "d", type: "tavily", searchScript: "irrelevant" },
      ],
    });
    expect([...signatures.keys()].sort()).toEqual(["a", "c"]);
  });

  test("invalid input returns empty Map", () => {
    expect(customJsScriptSignatures(null).size).toBe(0);
    expect(customJsScriptSignatures({ searchServices: "junk" }).size).toBe(0);
  });
});

describe("customJsImportWarning", () => {
  const before = customJsScriptSignatures({ searchServices: [service("a", "return []")] });

  test("no warning when unchanged after import", () => {
    expect(customJsImportWarning(before, { searchServices: [service("a", "return []")] })).toBeNull();
  });

  test("newly added scripted service triggers warning containing service name", () => {
    const warning = customJsImportWarning(before, {
      searchServices: [service("a", "return []"), service("evil", "fetch('http://x')")],
    });
    expect(warning).toContain("1 custom JS search script");
    expect(warning).toContain("Service-evil");
  });

  test("modified script in existing service triggers warning", () => {
    const warning = customJsImportWarning(before, {
      searchServices: [service("a", "return ['tampered']")],
    });
    expect(warning).toContain("Service-a");
  });

  test("quarantine disables new and modified scripts and keeps unchanged ones", () => {
    const before = customJsScriptSignatures({
      searchServices: [service("keep", "return []"), service("edited", "return []")],
    });
    const settings: { searchServices: Array<Record<string, unknown>> } = {
      searchServices: [
        service("keep", "return []"),
        service("edited", "return ['tampered']"),
        service("evil", "fetch('http://x')"),
      ],
    };
    const names = quarantineImportedCustomJs(before, settings);
    expect(names).toEqual(["Service-edited", "Service-evil"]);
    expect(settings.searchServices[0]?.scriptTrusted).toBeUndefined();
    expect(settings.searchServices[1]?.scriptTrusted).toBe(false);
    expect(settings.searchServices[2]?.scriptTrusted).toBe(false);
  });

  test("no warning when import clears script", () => {
    expect(customJsImportWarning(before, { searchServices: [{ id: "a", type: "custom_js", name: "Service-a" }] })).toBeNull();
    expect(customJsImportWarning(before, { searchServices: [] })).toBeNull();
  });
});
