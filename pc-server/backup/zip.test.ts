// backup/zip.ts unit tests (Topic 3 Z-1): forward-slash entry names, separator normalization, and zip64.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readZipEntries } from "../files/index";
import { createZipFromDirectory, listZipEntryNames, normalizeZipEntrySeparators } from "./zip";

function makeStage(): string {
  const stage = mkdtempSync(join(tmpdir(), "zip-test-stage-"));
  writeFileSync(join(stage, "settings.json"), '{"a":1}');
  mkdirSync(join(stage, "upload", "nested"), { recursive: true });
  writeFileSync(join(stage, "upload", "图 片.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(stage, "upload", "nested", "b.txt"), "deep");
  return stage;
}

// ── Minimal test zip builder (supports backslash names and zip64) ───────────
function buildZipFile(path: string, entries: { name: string; data: Buffer }[], opts?: { zip64?: boolean }): void {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const localOffsets: number[] = [];
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, entry.data);
    localOffsets.push(offset);
    offset += 30 + nameBuf.length + entry.data.length;
  }
  entries.forEach((entry, i) => {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const zip64Extra = opts?.zip64
      ? (() => {
          const extra = Buffer.alloc(12);
          extra.writeUInt16LE(0x0001, 0);
          extra.writeUInt16LE(8, 2);
          extra.writeBigUInt64LE(BigInt(localOffsets[i]), 4);
          return extra;
        })()
      : Buffer.alloc(0);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(zip64Extra.length, 30);
    central.writeUInt32LE(opts?.zip64 ? 0xffffffff : localOffsets[i], 42);
    centralChunks.push(central, nameBuf, zip64Extra);
  });
  const centralDir = Buffer.concat(centralChunks);
  const tail: Buffer[] = [];
  if (opts?.zip64) {
    const eocd64 = Buffer.alloc(56);
    eocd64.writeUInt32LE(0x06064b50, 0);
    eocd64.writeBigUInt64LE(44n, 4); // size of remaining record
    eocd64.writeBigUInt64LE(BigInt(entries.length), 24);
    eocd64.writeBigUInt64LE(BigInt(entries.length), 32);
    eocd64.writeBigUInt64LE(BigInt(centralDir.length), 40);
    eocd64.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + centralDir.length), 8);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    tail.push(eocd64, locator, eocd);
  } else {
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralDir.length, 12);
    eocd.writeUInt32LE(offset, 16);
    tail.push(eocd);
  }
  writeFileSync(path, Buffer.concat([...localChunks, centralDir, ...tail]));
}

describe("createZipFromDirectory (Z-1 carrier contract)", () => {
  test("entries use forward slashes without ./ prefix and match Android upload/ prefix", () => {
    const stage = makeStage();
    const zipPath = join(mkdtempSync(join(tmpdir(), "zip-test-out-")), "backup.zip");
    try {
      createZipFromDirectory(stage, zipPath, 60_000);
      const names = listZipEntryNames(zipPath);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(name).not.toContain("\\");
        expect(name.startsWith("./")).toBe(false);
      }
      // Android matching: zipEntry.name.startsWith("upload/")
      const uploadFiles = names.filter((n) => n.startsWith("upload/") && !n.endsWith("/"));
      expect(uploadFiles.sort()).toEqual(["upload/nested/b.txt", "upload/图 片.png"]);
      const entries = readZipEntries(Buffer.from(require("node:fs").readFileSync(zipPath)));
      const deep = entries.find((e) => e.name === "upload/nested/b.txt");
      expect(deep?.data.toString()).toBe("deep");
      const settings = entries.find((e) => e.name === "settings.json");
      expect(settings?.data.toString()).toBe('{"a":1}');
    } finally {
      rmSync(stage, { recursive: true, force: true });
      rmSync(join(zipPath, ".."), { recursive: true, force: true });
    }
  });
});

describe("normalizeZipEntrySeparators", () => {
  test("backslash entry names are patched in both central directory and local header", () => {
    const dir = mkdtempSync(join(tmpdir(), "zip-test-norm-"));
    const zipPath = join(dir, "bad.zip");
    try {
      buildZipFile(zipPath, [
        { name: "settings.json", data: Buffer.from("{}") },
        { name: "upload\\a.txt", data: Buffer.from("hello") },
        { name: "upload\\nested\\b.txt", data: Buffer.from("deep") },
      ]);
      expect(normalizeZipEntrySeparators(zipPath)).toBe(2);
      const names = listZipEntryNames(zipPath);
      expect(names).toEqual(["settings.json", "upload/a.txt", "upload/nested/b.txt"]);
      const entries = readZipEntries(Buffer.from(require("node:fs").readFileSync(zipPath)));
      expect(entries.find((e) => e.name === "upload/a.txt")?.data.toString()).toBe("hello");
      expect(entries.find((e) => e.name === "upload/nested/b.txt")?.data.toString()).toBe("deep");
      // Idempotent: second run is a no-op
      expect(normalizeZipEntrySeparators(zipPath)).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "win32")("real PowerShell CreateFromDirectory archive normalizes and parses", () => {
    const stage = makeStage();
    const dir = mkdtempSync(join(tmpdir(), "zip-test-ps-"));
    const zipPath = join(dir, "ps.zip");
    try {
      const script = [
        "Add-Type -AssemblyName System.IO.Compression.FileSystem",
        `[System.IO.Compression.ZipFile]::CreateFromDirectory('${stage.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}')`,
      ].join("; ");
      const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { timeout: 60_000 });
      expect(proc.exitCode).toBe(0);
      normalizeZipEntrySeparators(zipPath);
      const names = listZipEntryNames(zipPath);
      for (const name of names) expect(name).not.toContain("\\");
      expect(names.filter((n) => n.startsWith("upload/") && !n.endsWith("/")).sort()).toEqual([
        "upload/nested/b.txt",
        "upload/图 片.png",
      ]);
      const entries = readZipEntries(Buffer.from(require("node:fs").readFileSync(zipPath)));
      expect(entries.find((e) => e.name === "upload/nested/b.txt")?.data.toString()).toBe("deep");
    } finally {
      rmSync(stage, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("zip64 support", () => {
  test("EOCD placeholders and 0x0001 extra field local offset use 64-bit values", () => {
    const dir = mkdtempSync(join(tmpdir(), "zip-test-64-"));
    const zipPath = join(dir, "big.zip");
    try {
      buildZipFile(zipPath, [{ name: "upload\\big.bin", data: Buffer.from("payload") }], { zip64: true });
      expect(listZipEntryNames(zipPath)).toEqual(["upload\\big.bin"]);
      expect(normalizeZipEntrySeparators(zipPath)).toBe(1);
      expect(listZipEntryNames(zipPath)).toEqual(["upload/big.bin"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
