// service-depth.test.ts — Search depth registry tests: registered types, fallback defaults, and request body resolution.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { SEARCH_DEPTH_OPTIONS, resolveSearchDepth, searchDepthSpecOf } from "./service-depth";

describe("depth registry", () => {
  test("registers only the three services that consume depth", () => {
    expect(Object.keys(SEARCH_DEPTH_OPTIONS).sort()).toEqual(["linkup", "rikkahub", "tavily"]);
    expect(searchDepthSpecOf("exa")).toBeUndefined();
    expect(searchDepthSpecOf("custom_js")).toBeUndefined();
  });

  test("defaults fall within each service allowed values", () => {
    for (const spec of Object.values(SEARCH_DEPTH_OPTIONS)) expect(spec.values).toContain(spec.fallback);
  });

  test("uses valid user value; empty or out-of-range falls back to default", () => {
    expect(resolveSearchDepth({ type: "tavily", depth: "basic" })).toBe("basic");
    expect(resolveSearchDepth({ type: "tavily" })).toBe("advanced");
    expect(resolveSearchDepth({ type: "tavily", depth: "standard" })).toBe("advanced");
    expect(resolveSearchDepth({ type: "linkup", depth: "advanced" })).toBe("standard");
    expect(resolveSearchDepth({ type: "rikkahub", depth: "deep" })).toBe("deep");
    expect(resolveSearchDepth({ type: "brave", depth: "deep" })).toBeUndefined();
  });

  test("backend request bodies resolve depth via resolveSearchDepth", () => {
    const source = readFileSync(join(import.meta.dir, "index.ts"), "utf8");
    expect(source).not.toMatch(/service\.depth\s*\?\?/);
    expect(source).not.toMatch(/depth:\s*"standard"/);
    expect(source.match(/resolveSearchDepth\(service\)/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
  });
});
