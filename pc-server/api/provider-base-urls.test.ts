// provider-base-urls.test.ts — Behavior tests for baseUrlForKindSwitch.
// Tests two invariants:
//   R1: Switching formats on any preset provider stays within that provider's own URL family.
//   R2: Custom user-entered URLs (relays/self-hosted) are never overwritten.
import { describe, expect, test } from "bun:test";
import {
  BUILTIN_BASE_URLS,
  DEFAULT_BASE_URLS,
  PROVIDER_FORMAT_BASES,
  baseUrlForKindSwitch,
} from "../../web-ui/app/lib/provider-base-urls";

const KINDS = ["openai", "claude", "google"] as const;

// Preset provider id -> display name (for readable test failures)
const NAMES: Record<string, string> = {
  "1eeea727-9ee5-4cae-93e6-6fb01a4d051e": "OpenAI",
  "b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14": "Anthropic",
  "6ab18148-c138-4394-a46f-1cd8c8ceaa6d": "Gemini",
  "ff3cde7e-0f65-43d7-8fb2-6475c99f5990": "xAI",
  "f099ad5b-ef03-446d-8e78-7e36787f780b": "DeepSeek",
  "f76cae46-069a-4334-ab8e-224e4979e58c": "Alibaba Bailian",
  "3dfd6f9b-f9d9-417f-80c1-ff8d77184191": "Volcengine",
  "ef5d149b-8e34-404b-818c-6ec242e5c3c5": "Tencent Hunyuan",
  "3bc40dc1-b11a-46fa-863b-6306971223be": "Zhipu",
  "d6c4d8c6-3f62-4ca9-a6f3-7ade6b15ecc3": "Moonshot",
  "f4f8870e-82d3-495b-9b64-d58e508b3b2c": "StepFun",
  "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04": "NaAPI",
  "d5734028-d39b-4d41-9841-fd648d65440e": "OpenRouter",
  "386e0f29-8228-4512-affe-8fd8add82d88": "Vercel",
  "b4deabea-20fb-4101-a74c-65679c7e4754": "MiniMax",
  "a2bafe83-eaf8-47bf-a8c7-3dd82d89f637": "MIMO",
};

// Allowed URLs per provider after switching: factory + registered formats (plus protocol defaults for the big 3).
function allowedAddresses(id: string): Set<string> {
  const set = new Set<string>();
  const builtin = BUILTIN_BASE_URLS[id];
  if (builtin) set.add(builtin);
  for (const v of Object.values(PROVIDER_FORMAT_BASES[id] ?? {})) if (v) set.add(v);
  if (!builtin || Object.values(DEFAULT_BASE_URLS).includes(builtin)) {
    for (const v of Object.values(DEFAULT_BASE_URLS)) set.add(v);
  }
  return set;
}

describe("baseUrlForKindSwitch — R1 no round-trip drift", () => {
  test("every preset provider stays in its own URL family across 6 rounds of format switches", () => {
    for (const [id, name] of Object.entries(NAMES)) {
      const allowed = allowedAddresses(id);
      let current = BUILTIN_BASE_URLS[id]!;
      for (let round = 0; round < 6; round++) {
        for (const kind of KINDS) {
          current = baseUrlForKindSwitch(id, current, kind);
          if (!allowed.has(current)) {
            throw new Error(
              `${name} drifted to ${current} when switching to ${kind} (allowed: ${[...allowed].join(", ")})`,
            );
          }
        }
      }
      // Returning to openai must converge to the provider's own openai endpoint (or protocol default).
      const hasForeignDefault =
        [...allowed].some((u) => Object.values(DEFAULT_BASE_URLS).includes(u) && u !== BUILTIN_BASE_URLS[id]) ||
        Object.values(DEFAULT_BASE_URLS).includes(BUILTIN_BASE_URLS[id]!);
      if (hasForeignDefault || (Object.values(DEFAULT_BASE_URLS).includes(BUILTIN_BASE_URLS[id]!) && !PROVIDER_FORMAT_BASES[id]?.openai)) {
        expect(Object.values(DEFAULT_BASE_URLS)).toContain(current);
      } else {
        expect(current).toBe(PROVIDER_FORMAT_BASES[id]?.openai ?? BUILTIN_BASE_URLS[id]!);
      }
    }
  });

  test("Type 1 mirror: DeepSeek switches to /anthropic mirror for claude and back to factory for openai", () => {
    const id = "f099ad5b-ef03-446d-8e78-7e36787f780b";
    expect(baseUrlForKindSwitch(id, "https://api.deepseek.com/v1", "claude")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(baseUrlForKindSwitch(id, "https://api.deepseek.com/anthropic", "openai")).toBe(
      "https://api.deepseek.com/v1",
    );
  });

  test("Type 2 same-base: OpenRouter/xAI/Vercel keep factory base when switching to claude", () => {
    for (const id of [
      "d5734028-d39b-4d41-9841-fd648d65440e", // OpenRouter
      "ff3cde7e-0f65-43d7-8fb2-6475c99f5990", // xAI
      "386e0f29-8228-4512-affe-8fd8add82d88", // Vercel Gateway
      "e7a2b5c3-8f4d-4e6a-9b1c-3d5f7e8a2c04", // NaAPI
    ]) {
      const builtin = BUILTIN_BASE_URLS[id]!;
      for (const kind of KINDS) {
        expect(baseUrlForKindSwitch(id, builtin, kind)).toBe(builtin);
      }
    }
  });

  test("self-heals polluted DeepSeek base overwritten with official anthropic URL", () => {
    const id = "f099ad5b-ef03-446d-8e78-7e36787f780b";
    expect(baseUrlForKindSwitch(id, "https://api.anthropic.com/v1", "claude")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(baseUrlForKindSwitch(id, "https://api.anthropic.com/v1", "openai")).toBe(
      "https://api.deepseek.com/v1",
    );
  });

  test("Gemini: native <-> openai-compatible round-trip", () => {
    const id = "6ab18148-c138-4394-a46f-1cd8c8ceaa6d";
    expect(baseUrlForKindSwitch(id, "https://generativelanguage.googleapis.com/v1beta", "openai")).toBe(
      "https://generativelanguage.googleapis.com/v1beta/openai",
    );
    expect(
      baseUrlForKindSwitch(id, "https://generativelanguage.googleapis.com/v1beta/openai", "google"),
    ).toBe("https://generativelanguage.googleapis.com/v1beta");
  });

  test("big-three providers swap protocol defaults", () => {
    const openaiId = "1eeea727-9ee5-4cae-93e6-6fb01a4d051e";
    expect(baseUrlForKindSwitch(openaiId, DEFAULT_BASE_URLS.openai, "claude")).toBe(
      DEFAULT_BASE_URLS.claude,
    );
    expect(
      baseUrlForKindSwitch("b2c7e1a4-9f3d-4a6e-8c1b-5d7f9e2a3b14", DEFAULT_BASE_URLS.claude, "openai"),
    ).toBe(DEFAULT_BASE_URLS.openai);
  });
});

describe("baseUrlForKindSwitch — R2 never overwrite custom URLs", () => {
  test("custom relay URL is preserved verbatim across all providers and formats", () => {
    const custom = "https://my-relay.example.com/v1";
    for (const id of [...Object.keys(NAMES), "user-custom-provider"]) {
      for (const kind of KINDS) {
        expect(baseUrlForKindSwitch(id, custom, kind)).toBe(custom);
      }
    }
    expect(
      baseUrlForKindSwitch("f099ad5b-ef03-446d-8e78-7e36787f780b", "https://relay.example.com/", "google"),
    ).toBe("https://relay.example.com");
  });

  test("custom provider with empty URL fills protocol default", () => {
    for (const kind of KINDS) {
      expect(baseUrlForKindSwitch("user-custom", "", kind)).toBe(DEFAULT_BASE_URLS[kind]);
    }
  });
});
