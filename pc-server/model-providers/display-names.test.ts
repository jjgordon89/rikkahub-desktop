// display-names.test.ts — Behavior lock for official display-name resolution and persistence backfill.
// Core invariants: official names only claim rows where displayName === modelId (unclaimed);
// prefix rows are never used (another model in the family), (latest) noise is stripped, idempotent zero-write.
// Typographically equivalent official names are not claimed (no added value; persisting would lock out heuristics).

import { describe, expect, test } from "bun:test";

import { setState, state } from "../persistence/json-store";
import { backfillModelDisplayNames, isUnclaimedDisplayName, officialDisplayNameFor } from "./display-names";
import { model } from "./index";
import type { ModelCatalog } from "./model-limits";

function makeCatalog(): ModelCatalog {
  return {
    openai: {
      api: "https://api.openai.com/v1",
      models: {
        // Typographic-only (gpt-5.4 / gpt-5.4-mini): official name only normalizes casing/separators,
        // which heuristics already produce -> do not claim.
        "gpt-5.4": { name: "GPT-5.4", limit: { context: 400000 } },
        "gpt-5.4-mini": { name: "GPT-5.4 mini" },
        // Marketing name: character set differs from id (real added info) -> claim.
        "gpt-5.4-sol": { name: "GPT-5.6 Sol" },
      },
    } as never,
    anthropic: {
      models: {
        "claude-opus-4-5": { name: "Claude Opus 4.5 (latest)" },
        "claude-opus-4-5-20251101": { name: "Claude Opus 4.5" },
      },
    } as never,
    siliconflow: {
      models: {
        "tencent/Hunyuan-A13B-Instruct": { name: "tencent/Hunyuan-A13B-Instruct" },
      },
    } as never,
    google: {
      models: {
        "gemini-2.5-pro": { name: "Gemini 2.5 Pro" },
        "gemini-2.5-flash-image": { name: "Nano Banana" },
        "gemma-3-27b-it": { name: "Gemma 3 27B IT" },
      },
    } as never,
  };
}

function setProviders(models: unknown[]): void {
  setState({ settings: { providers: [{ id: "p1", name: "OpenAI", baseUrl: "https://api.openai.com/v1", models }] } } as never);
}
describe("officialDisplayNameFor", () => {
  const catalog = makeCatalog();

  test("exact id match returns official name; typographic-only variants are not claimed", () => {
    // Heuristics already produce GPT-5.4 / GPT-5.4 mini (byte-identical),
    // so official name adds nothing -> null (render-layer heuristic takes over)
    expect(officialDisplayNameFor(catalog, "api.openai.com", "gpt-5.4-mini")).toBeNull();
    expect(officialDisplayNameFor(catalog, "api.openai.com", "gpt-5.4")).toBeNull();
    // Marketing name (id gpt-5.4-sol, official GPT-5.6 Sol) carries real added info -> claim
    expect(officialDisplayNameFor(catalog, "api.openai.com", "gpt-5.4-sol")).toBe("GPT-5.6 Sol");
  });

  test("stripped (latest) still passes typographic gate; date-alias stripping is real info and claimed", () => {
    // Base row: after stripping (latest), Claude Opus 4.5 is typographically equivalent to id -> heuristic takes over
    expect(officialDisplayNameFor(catalog, "api.anthropic.com", "claude-opus-4-5")).toBeNull();
    // Alias row: official name drops the 8-digit date -> real added info, persist
    expect(officialDisplayNameFor(catalog, "api.anthropic.com", "claude-opus-4-5-20251101")).toBe("Claude Opus 4.5");
  });

  test("preserves non-latest parenthetical notes (real semantics)", () => {
    const withPreview = { openai: { api: "https://api.openai.com/v1", models: { m: { name: "Model X (preview)" } } } } as never as ModelCatalog;
    expect(officialDisplayNameFor(withPreview, "api.openai.com", "m")).toBe("Model X (preview)");
  });

  test("returns null without exact id match (never takes prefix row of another model)", () => {
    expect(officialDisplayNameFor(catalog, "api.openai.com", "gpt-5")).toBeNull();
    expect(officialDisplayNameFor(catalog, "api.openai.com", "gpt-5.4-turbo")).toBeNull();
  });

  test("returns null when catalog unloaded, id empty, or catalog entry has no name", () => {
    expect(officialDisplayNameFor(null, "api.openai.com", "gpt-5.4")).toBeNull();
    expect(officialDisplayNameFor(catalog, "api.openai.com", "")).toBeNull();
    const hollow = { openai: { api: "https://api.openai.com/v1", models: { a: {}, b: { name: "  " } } } } as never as ModelCatalog;
    expect(officialDisplayNameFor(hollow, "api.openai.com", "a")).toBeNull();
    expect(officialDisplayNameFor(hollow, "api.openai.com", "b")).toBeNull();
  });

  test("typographic equivalence gate: differing only in case/hyphens/slashes adds nothing, not claimed", () => {
    // Full id copied into name (siliconflow style; persisting would show raw slashed id)
    expect(officialDisplayNameFor(catalog, "api.siliconflow.cn", "tencent/Hunyuan-A13B-Instruct")).toBeNull();
    // Hyphen-to-space typographic variant (heuristics already produce equivalent form)
    expect(officialDisplayNameFor(catalog, "generativelanguage.googleapis.com", "gemma-3-27b-it")).toBeNull();
    expect(officialDisplayNameFor(catalog, "generativelanguage.googleapis.com", "gemini-2.5-pro")).toBeNull();
    // Rows with real added info are claimed as usual (marketing nickname differs from id)
    expect(officialDisplayNameFor(catalog, "generativelanguage.googleapis.com", "gemini-2.5-flash-image")).toBe("Nano Banana");
  });
});

describe("isUnclaimedDisplayName", () => {
  test("displayName equal to modelId is unclaimed (fetched list / default)", () => {
    expect(isUnclaimedDisplayName(model("gpt-5.4"))).toBe(true);
  });

  test("user custom / official / upstream names are already claimed and untouched", () => {
    expect(isUnclaimedDisplayName({ ...model("gpt-5.4"), displayName: "My Fast Model" })).toBe(false);
    expect(isUnclaimedDisplayName({ ...model("gpt-5.4"), displayName: "GPT-5.6 Sol" })).toBe(false);
  });

  test("lazy upstream name typographically equivalent to id is unclaimed (moonshot case)", () => {
    // Upstream copied id as lazy name (k3 -> "K3"): zero added info, yields to heuristic/official name.
    expect(isUnclaimedDisplayName({ ...model("k3"), displayName: "K3" })).toBe(true);
    expect(isUnclaimedDisplayName({ ...model("k3-256k"), displayName: "K3-256k" })).toBe(true);
    // Same for case/separator tweaks (names with real added info are unaffected)
    expect(isUnclaimedDisplayName({ ...model("gpt-5.4"), displayName: "GPT-5.4" })).toBe(true);
    expect(isUnclaimedDisplayName({ ...model("claude-opus-4-6"), displayName: "Claude Opus 4.6" })).toBe(true);
    // Intentional boundary: word-dropping rewrites (kimi-for-coding -> "K2.7 Coding") are not typographically
    // equivalent; indistinguishable from intentional upstream curation, so do not overreach.
    expect(isUnclaimedDisplayName({ ...model("kimi-for-coding"), displayName: "K2.7 Coding" })).toBe(false);
  });
});

describe("backfillModelDisplayNames", () => {
  test("fills only rows with real info; keeps typographic-equivalent unclaimed; preserves custom names; idempotent", () => {
    setProviders([model("gpt-5.4"), model("gpt-5.4-sol"), { ...model("gpt-5.4-mini"), displayName: "My Mini" }]);
    const catalog = makeCatalog();
    backfillModelDisplayNames(catalog);
    const models = state.settings.providers[0].models;
    // gpt-5.4 official name is typographically equivalent to id -> not persisted, stays unclaimed
    expect(models[0].displayName).toBe("gpt-5.4");
    // gpt-5.4-sol official name carries marketing info (GPT-5.6 Sol) -> persisted
    expect(models[1].displayName).toBe("GPT-5.6 Sol");
    // Custom name untouched
    expect(models[2].displayName).toBe("My Mini");
    backfillModelDisplayNames(catalog);
    expect(state.settings.providers[0].models[1].displayName).toBe("GPT-5.6 Sol");
  });

  test("zero writes when catalog is not loaded", () => {
    setProviders([model("gpt-5.4")]);
    const before = JSON.stringify(state.settings.providers);
    backfillModelDisplayNames(null);
    expect(JSON.stringify(state.settings.providers)).toBe(before);
  });
});
