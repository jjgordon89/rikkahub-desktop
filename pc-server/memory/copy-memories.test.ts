// memory/copy-memories.test.ts — Tests for copyAssistantMemories (new IDs, preserved content, independent copies).
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-memcopy-test-"));

const { setState, state } = await import("../persistence/json-store");
// Provide minimal State via setState so addMemory can look up assistant names.
setState({ ...state, settings: { assistants: [] } } as unknown as typeof state);

const { memoryStore } = await import("./index");

describe("copyAssistantMemories", () => {
  test("copies each memory with new id and preserved content; source and copy are independent", () => {
    memoryStore.clearAll();
    memoryStore.addMemory({ scope: "assistant", assistantId: "a1", content: "Prefers concise replies", source: "ai" }, false);
    memoryStore.addMemory({ scope: "assistant", assistantId: "a1", content: "Frequently uses Python", source: "manual" }, false);

    const copied = memoryStore.copyAssistantMemories("a1", "a2", false);
    expect(copied).toBe(2);
    const source = memoryStore.getAssistantMemories("a1");
    const target = memoryStore.getAssistantMemories("a2");
    expect(target.map((m) => m.content)).toEqual(source.map((m) => m.content));
    // New IDs: no overlap with source IDs.
    expect(target.map((m) => m.id).some((id) => source.some((m) => m.id === id))).toBe(false);
    // Source preserved (copy, not move).
    expect(memoryStore.getAssistantMemories("a1")).toHaveLength(2);
  });

  test("no-op returning 0 without creating empty group when source has no memories", () => {
    const count = memoryStore.copyAssistantMemories("no-such-assistant", "a3", false);
    expect(count).toBe(0);
    expect(memoryStore.getAssistantMemories("a3")).toEqual([]);
  });
});
