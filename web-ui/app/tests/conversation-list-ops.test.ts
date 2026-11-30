// Conversation list sort/merge/refresh contract tests (ordering, pagination, head refresh).
import { describe, expect, test } from "bun:test";

import type { ConversationListDto } from "~/types";
import { mergeConversationList, refreshConversationList, sortConversationList } from "~/lib/conversation-list-ops";

function item(id: string, updateAt: number, isPinned = false): ConversationListDto {
  return { id, assistantId: "a1", title: id, isPinned, createAt: 0, updateAt, isGenerating: false };
}

describe("sortConversationList", () => {
  test("pinned first, then by updateAt descending; does not mutate input", () => {
    const input = [item("old", 1), item("pinned", 2, true), item("new", 9)];
    const sorted = sortConversationList(input);
    expect(sorted.map((c) => c.id)).toEqual(["pinned", "new", "old"]);
    expect(input.map((c) => c.id)).toEqual(["old", "pinned", "new"]);
  });
});

describe("mergeConversationList", () => {
  test("overwrites matching ids, appends new ids, and re-sorts", () => {
    const base = [item("a", 5), item("b", 3)];
    const merged = mergeConversationList(base, [item("b", 9), item("c", 7)]);
    expect(merged.map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(merged.find((c) => c.id === "b")!.updateAt).toBe(9);
  });
});

describe("refreshConversationList", () => {
  test("replaces first replaceCount items with incoming and deduplicates tail", () => {
    const previous = [item("a", 9), item("b", 8), item("c", 7), item("d", 6)];
    // Refresh top two: a updated, e added; tail keeps c/d but c moved into incoming and must not duplicate
    const refreshed = refreshConversationList(previous, [item("a", 10), item("e", 9.5), item("c", 9.2)], 2);
    expect(refreshed.map((c) => c.id)).toEqual(["a", "e", "c", "d"]);
    expect(refreshed.filter((c) => c.id === "c")).toHaveLength(1);
  });

  test("replaceCount covering full list replaces the entire list", () => {
    const previous = [item("a", 9), item("b", 8)];
    const refreshed = refreshConversationList(previous, [item("x", 1)], 2);
    expect(refreshed.map((c) => c.id)).toEqual(["x"]);
  });
});
