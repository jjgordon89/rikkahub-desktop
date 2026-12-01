// 1-7/3-4 regression: extracted text sidecar cache (no longer stored inline in state.json).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";

import type { StoredFile } from "../foundation/types";
import { extractedTextPath, readExtractedTextSync, writeExtractedTextSidecar } from "./index";

const TEST_ID = 987654321;

function entry(id: number, extractedText?: string): StoredFile {
  return { id, path: "", fileName: "doc.pdf", mime: "application/pdf", size: 1, extractedText };
}

afterAll(() => {
  rmSync(extractedTextPath(TEST_ID), { force: true });
});

describe("extracted text sidecar cache (1-7)", () => {
  test("writes to files/<id>.extracted.txt and reads back", () => {
    writeExtractedTextSidecar(TEST_ID, "Full text content ABC");
    const sidecar = extractedTextPath(TEST_ID);
    expect(existsSync(sidecar)).toBe(true);
    expect(readFileSync(sidecar, "utf8")).toBe("Full text content ABC");
    expect(readExtractedTextSync(entry(TEST_ID))).toBe("Full text content ABC");
  });

  test("sidecar takes precedence over legacy inline field; falls back when absent", () => {
    expect(readExtractedTextSync(entry(TEST_ID, "legacy field"))).toBe("Full text content ABC");
    rmSync(extractedTextPath(TEST_ID), { force: true });
    expect(readExtractedTextSync(entry(TEST_ID, "legacy field"))).toBe("legacy field");
  });

  test("returns empty string when both sidecar and legacy field are absent", () => {
    expect(readExtractedTextSync(entry(TEST_ID))).toBe("");
  });

  test("empty text does not create a sidecar file", () => {
    writeExtractedTextSidecar(TEST_ID, "");
    expect(existsSync(extractedTextPath(TEST_ID))).toBe(false);
  });
});
