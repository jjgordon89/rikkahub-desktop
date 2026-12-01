// Regression tests for 3-way read failure classification in readStateFileWithRetry:
//   1) Corrupt JSON -> recovery chain + quarantine;
//   2) Transient I/O error (EBUSY/EPERM) -> exponential backoff retry;
//   3) Persistent I/O error -> rethrow (never fall back to stale backup).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readStateFileWithRetry } from "./state-load";

function tempFile(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "rkh-read-retry-"));
  const path = join(dir, "state.json");
  writeFileSync(path, content);
  return path;
}

describe("readStateFileWithRetry (3-way read failure classification)", () => {
  test("normal file reads in a single attempt", () => {
    const path = tempFile('{"settings":{"a":1}}');
    expect(readStateFileWithRetry(path)).toBe('{"settings":{"a":1}}');
  });

  test("rethrows ENOENT immediately without retry", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-read-retry-"));
    let reads = 0;
    expect(() =>
      readStateFileWithRetry(join(dir, "missing.json"), (p) => {
        reads += 1;
        throw new Error(`open ${p}: ENOENT: no such file or directory`);
      }),
    ).toThrow(/ENOENT/);
    expect(reads).toBe(1);
  });

  test("retries transient EBUSY locks and returns data on success", () => {
    const path = tempFile('{"ok":true}');
    let calls = 0;
    const result = readStateFileWithRetry(path, () => {
      calls += 1;
      if (calls <= 2) throw new Error(`read ${path}: EBUSY: resource busy or locked`);
      return '{"ok":true}';
    });
    expect(result).toBe('{"ok":true}');
    expect(calls).toBe(3);
  });

  test("persistent EPERM retries 3 times (4 reads total) then rethrows original I/O error", () => {
    const path = tempFile("{}");
    let calls = 0;
    let thrown: unknown = null;
    try {
      readStateFileWithRetry(path, () => {
        calls += 1;
        throw new Error(`open ${path}: EPERM: operation not permitted`);
      });
    } catch (err) {
      thrown = err;
    }
    expect(calls).toBe(4); // initial read + 3 retries
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("EPERM");
    expect(thrown).not.toBeInstanceOf(SyntaxError);
  });

  test("classifies common AV/indexer error codes (EBUSY/EPERM/EACCES/EAGAIN/UNKNOWN) as transient", () => {
    for (const code of ["EBUSY", "EPERM", "EACCES", "EAGAIN", "UNKNOWN"]) {
      const path = tempFile("{}");
      let calls = 0;
      const result = readStateFileWithRetry(path, () => {
        calls += 1;
        if (calls === 1) throw new Error(`read ${path}: ${code}: transient`);
        return '{"recovered":1}';
      });
      expect(result).toBe('{"recovered":1}');
      expect(calls).toBe(2);
    }
  });
});
