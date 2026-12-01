// 1-6 regression: fix attachment paths after data directory relocation.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StoredFile } from "../foundation/types";
import { repairRelocatedFilePathsIn } from "./state-load";

function makeFilesDir(): string {
  return mkdtempSync(join(tmpdir(), "rikka-files-"));
}

function entry(id: number, path: string, fileName = `doc${id}.pdf`): StoredFile {
  return { id, path, fileName, mime: "application/pdf", size: 1 };
}

describe("attachment path relocation fix (1-6)", () => {
  // Note: do not use a fake drive letter (e.g. Z:\) for missing paths — Windows existsSync
  // on a nonexistent drive triggers SMB resolution and can block for 21s (TCP SYN timeout).
  test("stale path (old dir gone) with basename in current files/ -> repoints to new path", () => {
    const dir = makeFilesDir();
    try {
      writeFileSync(join(dir, "7.pdf"), "x");
      const files = [entry(7, join(tmpdir(), "rikka-gone-dir", "old-files", "7.pdf"))];
      expect(repairRelocatedFilePathsIn(files, dir)).toBe(1);
      expect(files[0]!.path).toBe(join(dir, "7.pdf"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty path with matching <id><ext> (ext from fileName) -> fixed", () => {
    const dir = makeFilesDir();
    try {
      writeFileSync(join(dir, "3.pdf"), "x");
      const files = [entry(3, "")];
      expect(repairRelocatedFilePathsIn(files, dir)).toBe(1);
      expect(files[0]!.path).toBe(join(dir, "3.pdf"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("original path still valid -> untouched (user copied rather than moved)", () => {
    const dir = makeFilesDir();
    try {
      const livePath = join(dir, "5.pdf");
      writeFileSync(livePath, "x");
      const files = [entry(5, livePath)];
      expect(repairRelocatedFilePathsIn(files, dir)).toBe(0);
      expect(files[0]!.path).toBe(livePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("file bytes truly missing -> unchanged (404 on read is expected)", () => {
    const dir = makeFilesDir();
    try {
      const gonePath = join(tmpdir(), "rikka-gone-dir", "9.pdf");
      const files = [entry(9, gonePath)];
      expect(repairRelocatedFilePathsIn(files, dir)).toBe(0);
      expect(files[0]!.path).toBe(gonePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
