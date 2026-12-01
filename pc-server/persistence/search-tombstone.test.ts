// persistence/search-tombstone.test.ts — R1-12 regression: built-in search service backfill respects tombstones.
// Locks: (1) missing built-in types backfill when no tombstone, (2) tombstoned types do not resurrect
// (covered across restart/restore via normalizeState), (3) empty-list default backfill also respects tombstones,
// (4) tombstones are normalized (lowercased and deduplicated).

import { describe, expect, test } from "bun:test";
import { normalizeState } from "./state-load";
import type { JsonValue } from "../foundation/types";

function searchTypes(state: ReturnType<typeof normalizeState>): string[] {
  return (state.settings.searchServices as Array<Record<string, JsonValue>>)
    .map((s) => String(s.type ?? "").toLowerCase());
}

describe("R1-12 search service deletion tombstones", () => {
  test("no tombstone: missing built-in types backfill as before", () => {
    const state = normalizeState({
      settings: { searchServices: [{ type: "bing_local", id: "b1", name: "Bing" }] } as any,
    });
    const types = searchTypes(state);
    expect(types).toContain("tinyfish");
    expect(types).toContain("firecrawl");
    expect(types).toContain("grok");
  });

  test("with tombstone: deleted built-in type stays removed, others backfill", () => {
    const state = normalizeState({
      settings: {
        searchServices: [{ type: "bing_local", id: "b1", name: "Bing" }],
        dismissedSearchServiceTypes: ["tinyfish", "grok"],
      } as any,
    });
    const types = searchTypes(state);
    expect(types).not.toContain("tinyfish");
    expect(types).not.toContain("grok");
    expect(types).toContain("firecrawl");
  });

  test("empty list default backfill also respects tombstones", () => {
    const state = normalizeState({
      settings: { searchServices: [], dismissedSearchServiceTypes: ["tavily"] } as any,
    });
    const types = searchTypes(state);
    expect(types.length).toBeGreaterThan(0);
    expect(types).not.toContain("tavily");
  });

  test("deprecated Chinese search services are stripped while preserving active selection", () => {
    const state = normalizeState({
      settings: {
        searchServices: [
          { type: "zhipu", id: "z1", name: "Zhipu" },
          { type: "doubao", id: "d1", name: "Doubao" },
          { type: "tavily", id: "t1", name: "Tavily" },
          { type: "metaso", id: "m1", name: "Metaso" },
          { type: "bocha", id: "b1", name: "Bocha" },
        ],
        searchServiceSelected: 2,
      } as any,
    });
    const types = searchTypes(state);
    for (const type of ["zhipu", "doubao", "metaso", "bocha"]) expect(types).not.toContain(type);
    expect((state.settings.searchServices[state.settings.searchServiceSelected] as Record<string, JsonValue>).id).toBe("t1");
  });

  test("all-deprecated config backfills supported default services", () => {
    const state = normalizeState({
      settings: { searchServices: [{ type: "bocha", id: "b1", name: "Bocha" }] } as any,
    });
    expect(searchTypes(state)).toContain("bing_local");
    expect(searchTypes(state)).not.toContain("bocha");
    expect(state.settings.searchServiceSelected).toBe(0);
  });

  test("tombstone normalization: lowercases and deduplicates", () => {
    const state = normalizeState({
      settings: {
        searchServices: [{ type: "bing_local", id: "b1", name: "Bing" }],
        dismissedSearchServiceTypes: ["TinyFish", "tinyfish", " GROK ", 42 as unknown as string],
      } as any,
    });
    expect(state.settings.dismissedSearchServiceTypes).toEqual(["tinyfish", "grok"]);
    expect(searchTypes(state)).not.toContain("tinyfish");
  });
});
