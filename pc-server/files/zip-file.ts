// files/zip-file.ts — Central-directory random-access zip reader.
// Rule: matches Android java.util.zip.ZipFile semantics — reads only EOCD + central directory on open
// (tens of KB) and decompresses entries on demand, never decompressing unrequested entries.
// This bounds memory for DOCX/PPTX/EPUB parsing to a single entry rather than the whole archive.
// Supports store (0) and deflate (8), plus zip64 (>4GB archives/offsets).

import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { inflateRawSync } from "node:zlib";

export interface ZipEntryMeta {
  name: string;
  /** 0=store, 8=deflate */
  compression: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const EOCD64_LOCATOR_SIG = 0x07064b50;
const EOCD64_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;
/** Fixed 22-byte EOCD + max 65535-byte zip comment + 20-byte zip64 locator */
const EOCD_SEARCH_TAIL = 22 + 65535 + 20;

export class ZipFileReader {
  private fd: number;
  private fileSize: number;
  private list: ZipEntryMeta[] = [];
  private byName = new Map<string, ZipEntryMeta>();

  constructor(path: string) {
    this.fd = openSync(path, "r");
    try {
      this.fileSize = fstatSync(this.fd).size;
      this.parseCentralDirectory();
    } catch (err) {
      closeSync(this.fd);
      throw err;
    }
  }

  private readAt(position: number, length: number): Buffer {
    const buf = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const n = readSync(this.fd, buf, total, length - total, position + total);
      if (n <= 0) break;
      total += n;
    }
    return buf.subarray(0, total);
  }

  private parseCentralDirectory(): void {
    const tailLen = Math.min(this.fileSize, EOCD_SEARCH_TAIL);
    const tailPos = this.fileSize - tailLen;
    const tail = this.readAt(tailPos, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("not a zip file (EOCD signature missing)");
    let count: number = tail.readUInt16LE(eocd + 10);
    let cdSize: number = tail.readUInt32LE(eocd + 12);
    let cdOffset: number = tail.readUInt32LE(eocd + 16);
    // zip64: when EOCD fields are saturated, real values live in the zip64 EOCD record (located via the 20-byte locator before EOCD).
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locAt = eocd - 20;
      if (locAt >= 0 && tail.readUInt32LE(locAt) === EOCD64_LOCATOR_SIG) {
        const eocd64Pos = Number(tail.readBigUInt64LE(locAt + 8));
        const rec = this.readAt(eocd64Pos, 56);
        if (rec.length >= 56 && rec.readUInt32LE(0) === EOCD64_SIG) {
          count = Number(rec.readBigUInt64LE(32));
          cdSize = Number(rec.readBigUInt64LE(40));
          cdOffset = Number(rec.readBigUInt64LE(48));
        }
      }
    }
    const cd = this.readAt(cdOffset, cdSize);
    let off = 0;
    for (let i = 0; i < count && off + 46 <= cd.length; i += 1) {
      if (cd.readUInt32LE(off) !== CEN_SIG) break;
      const compression = cd.readUInt16LE(off + 10);
      let compressedSize: number = cd.readUInt32LE(off + 20);
      let uncompressedSize: number = cd.readUInt32LE(off + 24);
      const nameLen = cd.readUInt16LE(off + 28);
      const extraLen = cd.readUInt16LE(off + 30);
      const commentLen = cd.readUInt16LE(off + 32);
      let localHeaderOffset: number = cd.readUInt32LE(off + 42);
      const name = cd.subarray(off + 46, off + 46 + nameLen).toString("utf8");
      // zip64 extra field (id 0x0001): only saturated (0xFFFFFFFF) fields are present, in fixed
      // uncompressed -> compressed -> offset order.
      if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        let ep = off + 46 + nameLen;
        const epEnd = ep + extraLen;
        while (ep + 4 <= epEnd) {
          const fieldId = cd.readUInt16LE(ep);
          const fieldSize = cd.readUInt16LE(ep + 2);
          if (fieldId === 0x0001) {
            let fp = ep + 4;
            if (uncompressedSize === 0xffffffff) { uncompressedSize = Number(cd.readBigUInt64LE(fp)); fp += 8; }
            if (compressedSize === 0xffffffff) { compressedSize = Number(cd.readBigUInt64LE(fp)); fp += 8; }
            if (localHeaderOffset === 0xffffffff) { localHeaderOffset = Number(cd.readBigUInt64LE(fp)); }
            break;
          }
          ep += 4 + fieldSize;
        }
      }
      off += 46 + nameLen + extraLen + commentLen;
      if (!name || name.endsWith("/")) continue;
      const meta: ZipEntryMeta = { name, compression, compressedSize, uncompressedSize, localHeaderOffset };
      this.list.push(meta);
      if (!this.byName.has(name)) this.byName.set(name, meta);
    }
  }

  entries(): readonly ZipEntryMeta[] {
    return this.list;
  }

  getEntry(name: string): ZipEntryMeta | undefined {
    return this.byName.get(name);
  }

  /** Decompress a single entry (only that entry's bytes enter memory). Returns null if missing, corrupted, or unsupported compression. */
  readEntry(entry: string | ZipEntryMeta): Buffer | null {
    const meta = typeof entry === "string" ? this.byName.get(entry) : entry;
    if (!meta) return null;
    try {
      const header = this.readAt(meta.localHeaderOffset, 30);
      if (header.length < 30 || header.readUInt32LE(0) !== LOC_SIG) return null;
      // Local header name/extra lengths may differ from central directory (zip64/streaming writes); compute data start from local header.
      const nameLen = header.readUInt16LE(26);
      const extraLen = header.readUInt16LE(28);
      const raw = this.readAt(meta.localHeaderOffset + 30 + nameLen + extraLen, meta.compressedSize);
      if (raw.length !== meta.compressedSize) return null;
      if (meta.compression === 0) return raw;
      if (meta.compression === 8) return inflateRawSync(raw);
      return null;
    } catch {
      return null;
    }
  }

  close(): void {
    try { closeSync(this.fd); } catch { /* already closed */ }
  }
}

/** Convenience wrapper: open -> callback -> guaranteed close. */
export function withZipFile<T>(path: string, fn: (zip: ZipFileReader) => T): T {
  const zip = new ZipFileReader(path);
  try {
    return fn(zip);
  } finally {
    zip.close();
  }
}
