// foundation/origin-relay.test.ts — Origin relay logic: decision rules, record validation, page safety, allowlist contract.
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  LEGACY_DEFAULT_PORT,
  LEGACY_RELAY_KEYS,
  ORIGIN_RELAY_KEYS,
  RELAY_POST_PATH,
  RELAY_QUERY_KEY,
  RELAY_SCRIPT_ID,
  buildLandingInjection,
  buildRelayPageScript,
  filterRelayEntries,
  inferPreV4UiOrigin,
  parseUiOriginRecord,
  planOriginRelay,
  serializeUiOriginRecord,
} from "./origin-relay";

const CURRENT = "http://localhost:17455";
const BASE = {
  recordedOrigin: "http://localhost:8080",
  currentOrigin: CURRENT,
  uiConsumer: true,
  loopbackIntent: true,
  inContainer: false,
  hadStateBeforeBoot: true,
  peekedPreferredPort: null as number | null,
};

describe("planOriginRelay decision table", () => {
  test("recorded old origin != current -> relay", () => {
    expect(planOriginRelay(BASE)).toEqual({ kind: "relay", fromOrigin: "http://localhost:8080" });
  });

  test("rule 1: no UI consumer / non-loopback / container -> none", () => {
    expect(planOriginRelay({ ...BASE, uiConsumer: false })).toEqual({ kind: "none" });
    expect(planOriginRelay({ ...BASE, loopbackIntent: false })).toEqual({ kind: "none" });
    expect(planOriginRelay({ ...BASE, inContainer: true })).toEqual({ kind: "none" });
  });

  test("rule 3: old origin equals current (normalized) -> none", () => {
    expect(planOriginRelay({ ...BASE, recordedOrigin: CURRENT })).toEqual({ kind: "none" });
    // Trailing slash/case differences normalize to the same origin
    expect(planOriginRelay({ ...BASE, recordedOrigin: `${CURRENT}/` })).toEqual({ kind: "none" });
    expect(planOriginRelay({ ...BASE, recordedOrigin: "HTTP://LOCALHOST:8080" })).toEqual({
      kind: "relay",
      fromOrigin: "http://localhost:8080",
    });
  });

  test("rule 4: non-loopback / non-http recorded origin -> none", () => {
    expect(planOriginRelay({ ...BASE, recordedOrigin: "http://example.com:8080" })).toEqual({ kind: "none" });
    expect(planOriginRelay({ ...BASE, recordedOrigin: "https://localhost:8080" })).toEqual({ kind: "none" });
  });

  test("corrupt record -> none (do not fall back to inference)", () => {
    expect(planOriginRelay({ ...BASE, recordedOrigin: "not a url" })).toEqual({ kind: "none" });
  });
});

describe("[LEGACY-MIGRATION: pre-v4-ui-origin] legacy inference without record", () => {
  test("fresh install (no record, no state) -> none", () => {
    expect(planOriginRelay({ ...BASE, recordedOrigin: null, hadStateBeforeBoot: false })).toEqual({ kind: "none" });
  });

  test("upgrade: no record with state -> infer preferredPort or legacy default 8080", () => {
    expect(planOriginRelay({ ...BASE, recordedOrigin: null })).toEqual({
      kind: "relay",
      fromOrigin: `http://localhost:${LEGACY_DEFAULT_PORT}`,
    });
    expect(planOriginRelay({ ...BASE, recordedOrigin: null, peekedPreferredPort: 9000 })).toEqual({
      kind: "relay",
      fromOrigin: "http://localhost:9000",
    });
    // Inferred origin equals current -> none
    expect(
      planOriginRelay({ ...BASE, recordedOrigin: null, peekedPreferredPort: 17455 }),
    ).toEqual({ kind: "none" });
  });

  test("inferPreV4UiOrigin unit behavior", () => {
    expect(inferPreV4UiOrigin({ hadStateBeforeBoot: false, peekedPreferredPort: 9000 })).toBeNull();
    expect(inferPreV4UiOrigin({ hadStateBeforeBoot: true, peekedPreferredPort: null })).toBe(
      `http://localhost:${LEGACY_DEFAULT_PORT}`,
    );
    expect(inferPreV4UiOrigin({ hadStateBeforeBoot: true, peekedPreferredPort: 9000 })).toBe("http://localhost:9000");
  });
});

describe("record file format", () => {
  test("serialize -> parse round-trip", () => {
    const raw = serializeUiOriginRecord("http://localhost:17455", 123);
    expect(parseUiOriginRecord(raw)).toEqual({ v: 1, origin: "http://localhost:17455", updatedAt: 123 });
  });

  test("empty/corrupt/invalid record -> null without throwing", () => {
    expect(parseUiOriginRecord(null)).toBeNull();
    expect(parseUiOriginRecord("")).toBeNull();
    expect(parseUiOriginRecord("{broken")).toBeNull();
    expect(parseUiOriginRecord('{"v":2,"origin":"http://localhost:1","updatedAt":1}')).toBeNull();
    expect(parseUiOriginRecord('{"v":1,"origin":123,"updatedAt":1}')).toBeNull();
    expect(parseUiOriginRecord('{"v":1,"origin":"not a url","updatedAt":1}')).toBeNull();
    expect(parseUiOriginRecord('{"v":1,"origin":"http://localhost:1","updatedAt":"x"}')).toBeNull();
  });
});

describe("page construction & injection safety", () => {
  test("relay page script contains flags, target, nonce, allowlist, endpoint, query key, fallback", () => {
    const script = buildRelayPageScript({ to: "http://localhost:17455/settings", nonce: "n-123", keys: ["a", "b"] });
    expect(script).toContain("window.__RIKKAHUB_RELAY__=1");
    expect(script).toContain('"http://localhost:17455/settings"');
    expect(script).toContain('"n-123"');
    expect(script).toContain('["a","b"]');
    expect(script).toContain(`fetch("${RELAY_POST_PATH}"`);
    expect(script).toContain(`"${RELAY_QUERY_KEY}="+n`);
    // Failure fallback: redirect to new origin without credentials
    expect(script).toContain("go(false)");
    expect(script).toContain("1500");
  });

  test("landing data block escapes < so </script> cannot break out", () => {
    const injection = buildLandingInjection({
      "rikkahub.container-tabs.v2": '</script><script>alert(1)</script>',
    });
    expect(injection).toContain(`id="${RELAY_SCRIPT_ID}"`);
    expect(injection).not.toContain("</script><script>alert(1)</script>");
    expect(injection).toContain("\\u003c/script>\\u003cscript>alert(1)\\u003c/script>");
  });

  test("filterRelayEntries: allowlist filter + drops non-strings + defensive inputs", () => {
    const allowed = ["ok-key", "another"];
    expect(filterRelayEntries({ "ok-key": "v", evil: "x", "another": 5, __proto__: "y" }, allowed)).toEqual({ "ok-key": "v" });
    expect(filterRelayEntries(null, allowed)).toEqual({});
    expect(filterRelayEntries("str", allowed)).toEqual({});
    expect(filterRelayEntries([1, 2], allowed)).toEqual({});
  });
});

// ─── Allowlist contract ───────────────────────────────────────────────────────

const webUiAppDir = resolve(import.meta.dir, "..", "..", "web-ui", "app");

function collectWebUiSources(): string {
  let acc = "";
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) acc += readFileSync(full, "utf8");
    }
  };
  walk(webUiAppDir);
  return acc;
}

describe("allowlist contract (synced with web-ui)", () => {
  test("every ORIGIN_RELAY_KEYS entry exists in web-ui source", () => {
    const haystack = collectWebUiSources();
    for (const key of ORIGIN_RELAY_KEYS) {
      expect(haystack.includes(`"${key}"`)).toBe(true);
    }
  });

  test("sensitive mirror keys (containing API keys) are excluded", () => {
    const all = [...ORIGIN_RELAY_KEYS, ...LEGACY_RELAY_KEYS];
    for (const banned of [
      "rikkahub.settings.mirror.v1",
      "rikkahub.conversation-list.mirror.v1",
      "rikkahub.schema-status.mirror.v1",
    ]) {
      expect(all.includes(banned)).toBe(false);
    }
  });

  test("[LEGACY-MIGRATION: pre-v4-ui-origin] legacy theme keys match theme-provider constants", () => {
    const themeProvider = readFileSync(join(webUiAppDir, "components", "theme-provider.tsx"), "utf8");
    const defaultKey = /storageKey\s*=\s*"([^"]+)"/.exec(themeProvider)?.[1];
    const suffix = (name: string) => new RegExp(`const ${name}\\s*=\\s*"([^"]+)"`).exec(themeProvider)?.[1];
    const color = suffix("COLOR_THEME_STORAGE_SUFFIX");
    const user = suffix("USER_THEMES_STORAGE_SUFFIX");
    const light = suffix("LEGACY_CUSTOM_LIGHT_SUFFIX");
    const dark = suffix("LEGACY_CUSTOM_DARK_SUFFIX");
    expect(defaultKey).toBe("vite-ui-theme");
    expect([color, user, light, dark].every(Boolean)).toBe(true);
    // Constructed dynamically from storageKey + suffix; assert assembled strings match
    expect(LEGACY_RELAY_KEYS.includes(defaultKey!)).toBe(true);
    expect(LEGACY_RELAY_KEYS.includes(defaultKey! + color!)).toBe(true);
    expect(LEGACY_RELAY_KEYS.includes(defaultKey! + user!)).toBe(true);
    expect(LEGACY_RELAY_KEYS.includes(defaultKey! + light!)).toBe(true);
    expect(LEGACY_RELAY_KEYS.includes(defaultKey! + dark!)).toBe(true);
  });
});
