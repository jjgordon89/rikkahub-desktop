// model-providers/auth/catalog.test.ts — Shape lock for bundled subscription provider catalogs.
// Key invariants:
//   1. Data source is a static export of pi's built-in catalog (works in compiled exe), not reading pi source JSON by path;
//   2. Output is isomorphic to 'Fetch model list': UUID id (!= modelId, since findModel matches globally by id/modelId,
//      using bare modelId as id would collide across providers), uppercase modalities, TOOL/REASONING capability flags;
//   3. pi catalog's reasoning/input declarations take precedence over host name-based inference;
//   4. Refreshing the catalog preserves existing ids for matching modelIds.
import { describe, expect, test } from "bun:test";
import { bundledModelsFor } from "./catalog";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("bundledModelsFor", () => {
  test("Kimi Code catalog is non-empty and isomorphic to host models", () => {
    const models = bundledModelsFor("kimi-coding");
    expect(models.length).toBeGreaterThan(0);
    for (const m of models) {
      expect(m.id).toMatch(UUID_RE);
      expect(m.id).not.toBe(m.modelId);
      expect(m.type).toBe("CHAT");
      expect(m.inputModalities).toContain("TEXT");
      expect(m.inputModalities.every((x) => x === x.toUpperCase())).toBe(true);
      expect(m.abilities.every((x) => x === x.toUpperCase())).toBe(true);
    }
    const k3 = models.find((m) => m.modelId === "k3");
    expect(k3?.abilities).toContain("REASONING");
    expect(k3?.abilities).toContain("TOOL");
    expect(k3?.inputModalities).toContain("IMAGE");
    // Reasoning capability is not obvious from the name; supplied by pi catalog's reasoning:true.
    const k27 = models.find((m) => m.modelId === "kimi-for-coding");
    expect(k27?.abilities).toContain("REASONING");
  });

  test("ChatGPT (Codex) catalog is non-empty and all models are marked reasoning", () => {
    const models = bundledModelsFor("openai-codex");
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.abilities.includes("REASONING"))).toBe(true);
  });

  test("refreshing catalog preserves existing id for same modelId and assigns new id to new models", () => {
    const first = bundledModelsFor("kimi-coding");
    const keep = first.find((m) => m.modelId === "k3")!;
    const refreshed = bundledModelsFor("kimi-coding", [{ ...keep, id: "keep-me" }]);
    expect(refreshed.find((m) => m.modelId === "k3")?.id).toBe("keep-me");
    const other = refreshed.find((m) => m.modelId !== "k3")!;
    expect(other.id).toMatch(UUID_RE);
  });

  test("GitHub Copilot catalog is non-empty (includes models across all three protocols; host chat engine protocol choice is on the provider row)", () => {
    const models = bundledModelsFor("github-copilot");
    expect(models.length).toBeGreaterThan(10);
    expect(models.every((m) => m.id !== m.modelId)).toBe(true);
  });

  test("filters by availableModelIds allowlist (Copilot enterprise may enable a subset); skips filtering when missing or non-array", () => {
    const all = bundledModelsFor("github-copilot");
    expect(all.length).toBeGreaterThan(1);
    const keep = all[0];
    const filtered = bundledModelsFor("github-copilot", [], { availableModelIds: [keep.modelId] });
    expect(filtered).toHaveLength(1);
    expect(filtered[0].modelId).toBe(keep.modelId);
    // Empty array = allowlist exists but is empty -> empty catalog (honestly reflects credentials, does not pretend full access).
    expect(bundledModelsFor("github-copilot", [], { availableModelIds: [] })).toHaveLength(0);
    // Ids outside allowlist are excluded; existing id preservation for same modelId still applies after filtering.
    const partial = bundledModelsFor("github-copilot", [{ ...all[1], id: "keep-two" }], {
      availableModelIds: [all[1].modelId],
    });
    expect(partial).toHaveLength(1);
    expect(partial[0].id).toBe("keep-two");
    // Credentials without availableModelIds (not written by pi) -> return full catalog.
    expect(bundledModelsFor("github-copilot", [], null)).toHaveLength(all.length);
    expect(bundledModelsFor("github-copilot", [], { other: 1 })).toHaveLength(all.length);
  });
});
