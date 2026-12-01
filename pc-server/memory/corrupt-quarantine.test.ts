// 9-1/6-3 regression: quarantine corrupt memory files instead of overwriting with empty data.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { memoryStore } from "./index";

describe("memory corruption quarantine (6-3)", () => {
  test("parse failure returns fallback and renames original to .corrupt-<ts>", () => {
    const dir = mkdtempSync(join(tmpdir(), "rikka-mem-"));
    try {
      const filePath = join(dir, "global_memory.json");
      writeFileSync(filePath, "{broken json!!");
      const result = memoryStore.readFile(filePath, { memories: [] as unknown[] });
      expect(result).toEqual({ memories: [] });
      const quarantined = readdirSync(dir).filter((name) => name.startsWith("global_memory.json.corrupt-"));
      expect(quarantined).toHaveLength(1);
      expect(readFileSync(join(dir, quarantined[0]!), "utf8")).toBe("{broken json!!");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing file returns fallback without creating quarantine file", () => {
    const dir = mkdtempSync(join(tmpdir(), "rikka-mem-"));
    try {
      const result = memoryStore.readFile(join(dir, "missing.json"), { ok: true });
      expect(result).toEqual({ ok: true });
      expect(readdirSync(dir)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
