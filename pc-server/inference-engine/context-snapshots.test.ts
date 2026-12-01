// Topic 12: Unit tests for frozen context snapshots (freezing, invalidation, key dimensions, LRU cap).
import { afterEach, describe, expect, test } from "bun:test";

import type { Assistant } from "../foundation/types";
import { frozenContextBlocks, invalidateContextSnapshots } from "./context-snapshots";

function fakeAssistant(overrides: Partial<Assistant> = {}): Assistant {
  return { id: "assistant-1", enableMemory: true, enableRecentChatsReference: true, ...overrides } as Assistant;
}

/** Stub builder returning incrementing content to assert rebuild counts. */
function countingBuild() {
  const state = { calls: 0 };
  const build = (): readonly [string, string] => {
    state.calls += 1;
    return [`memory-v${state.calls}`, `recent-v${state.calls}`];
  };
  return { state, build };
}

afterEach(() => {
  invalidateContextSnapshots();
});

describe("frozenContextBlocks", () => {
  test("reuses snapshot for same conversation+assistant without rebuilding", () => {
    const { state, build } = countingBuild();
    const assistant = fakeAssistant();
    const first = frozenContextBlocks(assistant, "conv-1", build);
    const second = frozenContextBlocks(assistant, "conv-1", build);
    expect(first).toEqual(["memory-v1", "recent-v1"]);
    expect(second).toBe(first);
    expect(state.calls).toBe(1);
  });

  test("isolates snapshots per conversation and rebuilds after invalidation", () => {
    const { state, build } = countingBuild();
    const assistant = fakeAssistant();
    frozenContextBlocks(assistant, "conv-1", build);
    const other = frozenContextBlocks(assistant, "conv-2", build);
    expect(other).toEqual(["memory-v2", "recent-v2"]);
    invalidateContextSnapshots();
    const rebuilt = frozenContextBlocks(assistant, "conv-1", build);
    expect(rebuilt).toEqual(["memory-v3", "recent-v3"]);
    expect(state.calls).toBe(3);
  });

  test("rebuilds when assistant or relevant toggles change", () => {
    const { state, build } = countingBuild();
    frozenContextBlocks(fakeAssistant(), "conv-1", build);
    frozenContextBlocks(fakeAssistant({ id: "assistant-2" }), "conv-1", build);
    frozenContextBlocks(fakeAssistant({ enableMemory: false }), "conv-1", build);
    frozenContextBlocks(fakeAssistant({ enableRecentChatsReference: false }), "conv-1", build);
    expect(state.calls).toBe(4);
  });

  test("evicts oldest beyond 200-entry LRU cap while keeping active entries", () => {
    const { state, build } = countingBuild();
    const assistant = fakeAssistant();
    frozenContextBlocks(assistant, "conv-keep", build);
    for (let i = 0; i < 199; i += 1) {
      frozenContextBlocks(assistant, `conv-${i}`, build);
      // Touch conv-keep so it stays fresh
      frozenContextBlocks(assistant, "conv-keep", build);
    }
    expect(state.calls).toBe(200);
    // Insert one more to evict conv-0; conv-keep remains cached
    frozenContextBlocks(assistant, "conv-overflow", build);
    frozenContextBlocks(assistant, "conv-keep", build);
    expect(state.calls).toBe(201);
    frozenContextBlocks(assistant, "conv-0", build);
    expect(state.calls).toBe(202);
  });
});
