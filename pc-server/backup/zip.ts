// backup/zip.ts — Backup zip packaging and entry-name normalization (Topic 3 Z-1)
// On Windows, PowerShell [ZipFile]::CreateFromDirectory writes backslash separators (upload\a.png),
// which breaks Android/Linux zip readers expecting forward slashes. After creating the zip,
// we patch 0x5C->0x2F in both central directory and local headers (zip64-aware, preserves offsets/CRCs).
// Do NOT replace with Windows bsdtar (writes ANSI codepage names, corrupting non-ASCII filenames).

import { closeSync, existsSync, fstatSync, openSync, readSync, statSync, writeSync } from "node:fs";

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done);
    if (n <= 0) throw new Error(`zip read out of bounds: pos=${position} len=${length}`);
    done += n;
  }
  return buf;
}

type CentralEntry = {
  /** Absolute offset of the name field in the central directory record. */
  centralNameAt: number;
  /** Absolute offset of the corresponding local file header (zip64-aware). */
  localHeaderAt: number;
  name: Buffer;
};

/** Locate EOCD -> central directory and iterate records (zip64-aware). */
function forEachCentralEntry(fd: number, cb: (entry: CentralEntry) => void): void {
  const fileSize = fstatSync(fd).size;
  // Scan tail window backwards for EOCD signature PK\x05\x06.
  const windowLen = Math.min(fileSize, 22 + 65535);
  const tail = readAt(fd, fileSize - windowLen, windowLen);
  let eocdInTail = -1;
  for (let i = windowLen - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      eocdInTail = i;
      break;
    }
  }
  if (eocdInTail < 0) throw new Error("Invalid zip: EOCD not found");
  const eocdAt = fileSize - windowLen + eocdInTail;
  let totalEntries: number = tail.readUInt16LE(eocdInTail + 10);
  let centralOffset: number = tail.readUInt32LE(eocdInTail + 16);
  if (totalEntries === 0xffff || centralOffset === 0xffffffff) {
    // zip64: 20-byte locator (PK\x06\x07) precedes EOCD; +8 holds 64-bit zip64 EOCD offset.
    const locator = readAt(fd, eocdAt - 20, 20);
    if (locator.readUInt32LE(0) !== 0x07064b50) throw new Error("Invalid zip: missing zip64 locator");
    const eocd64At = Number(locator.readBigUInt64LE(8));
    const eocd64 = readAt(fd, eocd64At, 56);
    if (eocd64.readUInt32LE(0) !== 0x06064b50) throw new Error("Invalid zip: zip64 EOCD signature mismatch");
    totalEntries = Number(eocd64.readBigUInt64LE(32));
    centralOffset = Number(eocd64.readBigUInt64LE(48));
  }
  let pos = centralOffset;
  for (let i = 0; i < totalEntries; i++) {
    const fixed = readAt(fd, pos, 46);
    if (fixed.readUInt32LE(0) !== 0x02014b50) throw new Error(`Invalid zip: central directory signature mismatch at entry ${i}`);
    const nameLen = fixed.readUInt16LE(28);
    const extraLen = fixed.readUInt16LE(30);
    const commentLen = fixed.readUInt16LE(32);
    const name = readAt(fd, pos + 46, nameLen);
    let localHeaderAt: number = fixed.readUInt32LE(42);
    if (localHeaderAt === 0xffffffff) {
      // Read local offset from 0x0001 zip64 extra field (ordered: uncompressed, compressed, local offset, disk).
      const extra = readAt(fd, pos + 46 + nameLen, extraLen);
      let cursor = 0;
      let found = false;
      while (cursor + 4 <= extra.length) {
        const id = extra.readUInt16LE(cursor);
        const size = extra.readUInt16LE(cursor + 2);
        if (id === 0x0001) {
          let dataOff = cursor + 4;
          if (fixed.readUInt32LE(24) === 0xffffffff) dataOff += 8; // uncompressed size placeholder
          if (fixed.readUInt32LE(20) === 0xffffffff) dataOff += 8; // compressed size placeholder
          localHeaderAt = Number(extra.readBigUInt64LE(dataOff));
          found = true;
          break;
        }
        cursor += 4 + size;
      }
      if (!found) throw new Error(`Invalid zip: entry ${i} zip64 extra field missing local offset`);
    }
    cb({ centralNameAt: pos + 46, localHeaderAt, name });
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

/** List all zip entry names in central-directory order (for tests/smoke checks). */
export function listZipEntryNames(zipPath: string): string[] {
  const fd = openSync(zipPath, "r");
  try {
    const names: string[] = [];
    forEachCentralEntry(fd, ({ name }) => names.push(name.toString("utf-8")));
    return names;
  } finally {
    closeSync(fd);
  }
}

/** Normalize backslashes to forward slashes in both central directory and local headers.
 *  Byte length is unchanged so offsets and CRCs remain valid. Returns patched entry count. */
export function normalizeZipEntrySeparators(zipPath: string): number {
  const fd = openSync(zipPath, "r+");
  try {
    let patched = 0;
    forEachCentralEntry(fd, ({ centralNameAt, localHeaderAt, name }) => {
      if (!name.includes(0x5c)) return;
      const fixedName = Buffer.from(name);
      for (let i = 0; i < fixedName.length; i++) {
        if (fixedName[i] === 0x5c) fixedName[i] = 0x2f;
      }
      writeSync(fd, fixedName, 0, fixedName.length, centralNameAt);
      const localFixed = readAt(fd, localHeaderAt, 30);
      if (localFixed.readUInt32LE(0) !== 0x04034b50) throw new Error("Invalid zip: local header signature mismatch");
      const localNameLen = localFixed.readUInt16LE(26);
      if (localNameLen === fixedName.length) {
        writeSync(fd, fixedName, 0, fixedName.length, localHeaderAt + 30);
      }
      patched++;
    });
    return patched;
  } finally {
    closeSync(fd);
  }
}

/** Package stage directory into a zip file (PowerShell + separator normalization on Windows; zip CLI elsewhere). */
export function createZipFromDirectory(stageDir: string, targetZipPath: string, timeoutMs: number): void {
  if (process.platform !== "win32") {
    const proc = Bun.spawnSync(["zip", "-rq", targetZipPath, "."], { cwd: stageDir, timeout: timeoutMs });
    if (proc.exitCode !== 0) {
      const stderr = new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 500);
      throw new Error(`Zip creation failed (exit ${proc.exitCode}): ${stderr || "unknown error"}`);
    }
    return;
  }
  const script = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem",
    `[System.IO.Compression.ZipFile]::CreateFromDirectory('${stageDir.replace(/'/g, "''")}', '${targetZipPath.replace(/'/g, "''")}')`,
  ].join("; ");
  const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { timeout: timeoutMs });
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr ?? new Uint8Array()).slice(0, 500);
    const stdout = new TextDecoder().decode(proc.stdout ?? new Uint8Array()).slice(0, 200);
    throw new Error(`Zip creation failed (exit ${proc.exitCode}): ${stderr || stdout || "unknown error"}`);
  }
  if (!existsSync(targetZipPath) || statSync(targetZipPath).size === 0) {
    throw new Error("Zip creation failed: archive missing or empty after PowerShell exited 0");
  }
  normalizeZipEntrySeparators(targetZipPath);
}
