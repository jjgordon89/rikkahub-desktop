// Display diff parser tests: format from pc-server/workspace/tools/edit-diff.ts
// generateDiffString (`+12 added`, `-12 removed`, ` 12 context`, `    ...` ellipsis).
import { describe, expect, test } from "bun:test";

import { parseDiffLines, parseDiffStats } from "~/components/workspace/diff-view";

const SAMPLE = ["  1 const a = 1;", "-  2 const b = 2;", "+  2 const b = 3;", "+  3 const c = 4;", "      ...", " 10 export {};"].join(
  "\n",
);

describe("parseDiffLines", () => {
  test("parses sign, line number, and content", () => {
    const lines = parseDiffLines(SAMPLE);
    expect(lines[0]).toEqual({ sign: " ", lineNo: "1", text: "const a = 1;" });
    expect(lines[1]).toEqual({ sign: "-", lineNo: "2", text: "const b = 2;" });
    expect(lines[2]).toEqual({ sign: "+", lineNo: "2", text: "const b = 3;" });
  });

  test("recognizes ellipsis skip markers", () => {
    const lines = parseDiffLines(SAMPLE);
    expect(lines[4]!.ellipsis).toBe(true);
  });

  test("falls back to context for malformed lines without throwing", () => {
    const lines = parseDiffLines("arbitrary text");
    expect(lines).toHaveLength(1);
    expect(lines[0]!.sign).toBe(" ");
  });

  test("empty string returns empty list", () => {
    expect(parseDiffLines("")).toEqual([]);
  });
});

describe("parseDiffStats", () => {
  test("counts +N/-M additions and deletions", () => {
    expect(parseDiffStats(SAMPLE)).toEqual({ added: 2, removed: 1 });
  });

  test("no changes", () => {
    expect(parseDiffStats("  1 a\n  2 b")).toEqual({ added: 0, removed: 0 });
  });
});
