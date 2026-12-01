// Unit tests for foundation/utils pure helpers (parts extraction, templates, id collection ops).
import { describe, expect, test } from "bun:test";

import {
  applyPlaceholders,
  cloneJson,
  deleteById,
  estimateTokens,
  message,
  reasoningFromParts,
  renderTemplate,
  reorderByIds,
  safeJsonParse,
  textFromParts,
  uniqueStrings,
  upsertById,
  validateKnownJsonIds,
} from "./utils";
import type { JsonValue, MessagePart } from "./types";

describe("textFromParts", () => {
  test("joins text parts and ignores other types", () => {
    const parts: MessagePart[] = [
      { type: "text", text: "hello" },
      { type: "reasoning", reasoning: "thinking" },
      { type: "text", text: "world" },
    ];
    expect(textFromParts(parts)).toBe("hello\n\nworld");
  });

  test("tolerates legacy error/pending tool output payloads", () => {
    expect(textFromParts([{ error: "boom" }, { type: "text", text: "ok" }])).toBe("ok");
    expect(textFromParts([{ pending: true, questions: [] }])).toBe("");
  });

  test("returns empty string for empty array", () => {
    expect(textFromParts([])).toBe("");
  });
});

describe("reasoningFromParts", () => {
  test("extracts only reasoning parts joined by newline", () => {
    const parts: MessagePart[] = [
      { type: "reasoning", reasoning: "a" },
      { type: "text", text: "skip" },
      { type: "reasoning", reasoning: "b" },
    ];
    expect(reasoningFromParts(parts)).toBe("a\nb");
  });
});

describe("message factory", () => {
  test("sets finishedAt for ASSISTANT and null for USER", () => {
    const assistant = message("ASSISTANT", [{ type: "text", text: "hi" }]);
    expect(assistant.finishedAt).not.toBeNull();
    const user = message("USER", []);
    expect(user.finishedAt).toBeNull();
    expect(user.id).toBeTruthy();
    expect(user.annotations).toEqual([]);
  });
});

describe("applyPlaceholders / renderTemplate", () => {
  test("replaces both double and single braces and keeps unknown keys", () => {
    const vars = { name: "Rikka", role: "user" };
    expect(applyPlaceholders("{{ name }} / { role } / {{ missing }}", vars)).toBe("Rikka / user / {{ missing }}");
  });

  test("renderTemplate replaces only double braces", () => {
    expect(renderTemplate("{{ name }} { name }", { name: "x" })).toBe("x { name }");
  });
});

describe("estimateTokens", () => {
  test("estimates CJK at 0.9/char and others at 1/4, rounded up with min 1", () => {
    expect(estimateTokens("")).toBe(1);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("你好")).toBe(2); // 2 * 0.9 = 1.8 → 2
  });
});

describe("collection operations by id", () => {
  const items: JsonValue[] = [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
  ];

  test("upsertById updates existing item", () => {
    const { items: next, item } = upsertById(items, { id: "a", name: "A2" });
    expect(item).toEqual({ id: "a", name: "A2" } as typeof item);
    expect(next).toEqual([{ id: "a", name: "A2" }, { id: "b", name: "B" }]);
  });

  test("upsertById appends new item and generates missing id", () => {
    const { items: next } = upsertById(items, { id: "c", name: "C" });
    expect(next).toHaveLength(3);
    const { item } = upsertById(items, { name: "noid" });
    expect(String(item.id)).toBeTruthy();
  });

  test("deleteById removes only matching item", () => {
    expect(deleteById(items, "a")).toEqual([{ id: "b", name: "B" }]);
    expect(deleteById(items, "zzz")).toEqual(items);
  });

  test("reorderByIds reorders listed items first and appends unlisted", () => {
    const three: JsonValue[] = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(reorderByIds(three, ["c", "a"])).toEqual([{ id: "c" }, { id: "a" }, { id: "b" }]);
  });

  test("validateKnownJsonIds throws on unknown id and returns known ids", () => {
    expect(validateKnownJsonIds(items, ["a", "b"], "test")).toEqual(["a", "b"]);
    expect(() => validateKnownJsonIds(items, ["a", "nope"], "test")).toThrow(/unknown id: nope/);
  });
});

describe("misc utilities", () => {
  test("uniqueStrings deduplicates, trims, and drops blanks", () => {
    expect(uniqueStrings([" a ", "a", "", null, undefined, "b"])).toEqual(["a", "b"]);
  });

  test("safeJsonParse returns empty object on invalid JSON", () => {
    expect(safeJsonParse("{\"x\":1}")).toEqual({ x: 1 });
    expect(safeJsonParse("not json")).toEqual({});
  });

  test("cloneJson deep-clones without mutating original", () => {
    const original = { nested: { list: [1, 2] } };
    const copy = cloneJson(original);
    copy.nested.list.push(3);
    expect(original.nested.list).toEqual([1, 2]);
  });
});
