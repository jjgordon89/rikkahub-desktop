import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseSha256Sums, parseSha256Token, sha256File } from "./checksum";

describe("release checksum parsing", () => {
  test("reads a matching SHA256SUMS line", () => {
    const text = [
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  other.exe",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *Rikkahub_1.2.3_x64-setup.exe",
    ].join("\n");
    expect(parseSha256Sums(text, "Rikkahub_1.2.3_x64-setup.exe")).toBe("b".repeat(64));
    expect(parseSha256Sums(text, "missing.exe")).toBeNull();
  });

  test("reads a single-token sidecar file", () => {
    expect(parseSha256Token(`${"c".repeat(64)}  Rikkahub.exe\n`)).toBe("c".repeat(64));
    expect(parseSha256Token("not a hash")).toBeNull();
  });

  test("hashes a file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-sum-"));
    const path = join(dir, "payload.bin");
    writeFileSync(path, "abc");
    expect(await sha256File(path)).toBe(createHash("sha256").update("abc").digest("hex"));
  });
});
