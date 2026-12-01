// foundation/windows-names.test.ts — Unit tests for single-source Windows reserved device name utilities.
// Creating literal reserved-name files uses \\?\ NT path writes (same channel as in-the-wild creators) and only applies on win32,
// guarded with test.if(onWindows); pure predicates are always tested cross-platform.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWindowsReservedName, reservedNameSafeFsPath, sweepWindowsReservedNames, windowsSafeFsPath } from "./windows-names";

const onWindows = process.platform === "win32";
const labDir = mkdtempSync(join(tmpdir(), "rkh-winnames-"));

afterAll(() => {
  // Leftover reserved-name files must be cleaned via NT paths; plain recursive rmSync cannot delete them on win32
  sweepWindowsReservedNames(labDir);
  rmSync(labDir, { recursive: true, force: true });
});

describe("isWindowsReservedName: bare/extension/case matrix", () => {
  test("matches classic device names bare or with extensions, case-insensitive", () => {
    for (const name of ["nul", "NUL", "Nul", "con", "PRN", "aux", "com1", "COM9", "lpt1", "LPT9", "nul.txt", "CON.log", "com3.tar.gz"]) {
      expect(isWindowsReservedName(name)).toBe(true);
    }
  });
  test("does not match normal names, similar prefixes, or out-of-range numbers", () => {
    for (const name of ["null", "nulx", "console", "com0", "com10", "lpt0", "auxiliary", "prnt", ".nul", "a.nul", "readme.md", ""]) {
      expect(isWindowsReservedName(name)).toBe(false);
    }
  });
});

describe("windowsSafeFsPath: NT prefix forms", () => {
  test.if(onWindows)("adds \\\\?\\ prefix to drive paths; keeps existing prefix; converts UNC to \\\\?\\UNC", () => {
    expect(windowsSafeFsPath(String.raw`D:\ws\files\nul`)).toBe(String.raw`\\?\D:\ws\files\nul`);
    expect(windowsSafeFsPath(String.raw`\\?\D:\already`)).toBe(String.raw`\\?\D:\already`);
    expect(windowsSafeFsPath(String.raw`\\server\share\nul`)).toBe(String.raw`\\?\UNC\server\share\nul`);
  });
  test.if(!onWindows)("returns unchanged on non-win32 platforms", () => {
    expect(windowsSafeFsPath("/tmp/nul")).toBe("/tmp/nul");
  });
  test("reservedNameSafeFsPath: uses safe form for reserved names and leaves normal names unchanged", () => {
    const normal = join(labDir, "readme.md");
    expect(reservedNameSafeFsPath(normal)).toBe(normal);
    const reserved = join(labDir, "nul");
    if (onWindows) {
      expect(reservedNameSafeFsPath(reserved).startsWith("\\\\?\\")).toBe(true);
    } else {
      expect(reservedNameSafeFsPath(reserved)).toBe(reserved);
    }
  });
});

describe("sweepWindowsReservedNames: top-level bare reserved name sweep", () => {
  test.if(onWindows)("removes literal nul/com3 files; leaves normal files, reserved names with extensions, and subdirectory leftovers untouched", async () => {
    const dir = join(labDir, "sweep-case");
    const sub = join(dir, "sub");
    mkdirSync(sub, { recursive: true });
    // Create literal reserved-name files with Bun.write + NT path: node:fs special-cases bare nul (even with NT prefix,
    // verified 2026-09), whereas Bun.write allows it — same write path as in-the-wild Bun relative writes.
    await Bun.write(windowsSafeFsPath(join(dir, "nul")), "stray");
    await Bun.write(windowsSafeFsPath(join(dir, "COM3")), "stray");
    await Bun.write(windowsSafeFsPath(join(dir, "nul.txt")), "not-bare");
    writeFileSync(join(dir, "keep.md"), "keep");
    await Bun.write(windowsSafeFsPath(join(sub, "nul")), "deep-stray");

    const removed = sweepWindowsReservedNames(dir).sort();
    expect(removed).toEqual(["COM3", "nul"]);

    const rest = readdirSync(dir).sort();
    expect(rest).toEqual(["keep.md", "nul.txt", "sub"]);
    // Leftovers in subdirectories are outside top-level sweep scope (can be handled manually in file panel)
    expect(existsSync(windowsSafeFsPath(join(sub, "nul")))).toBe(true);
    // Clean nested leftover so afterAll recursive removal does not hang on win32
    sweepWindowsReservedNames(sub);
  });
  test.if(onWindows)("silently returns empty when target directory does not exist", () => {
    expect(sweepWindowsReservedNames(join(labDir, "no-such-dir"))).toEqual([]);
  });
  test.if(!onWindows)("always a no-op on non-win32 platforms", () => {
    const dir = join(labDir, "posix-case");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "nul"), "legit-posix-file");
    expect(sweepWindowsReservedNames(dir)).toEqual([]);
    expect(existsSync(join(dir, "nul"))).toBe(true);
  });
});
