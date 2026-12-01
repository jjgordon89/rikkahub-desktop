// foundation/windows-names.ts — Single-source utilities for Windows reserved device names (CON/PRN/AUX/NUL/COM1-9/LPT1-9).
//
// Background (2.0.0 beta issue #4): a literal file named `nul` appeared under workspace files/, and Explorer failed to delete it with
// "Invalid MS-DOS function". Cause: Win32 resolves these names in any directory as DOS devices (CreateFile
// "D:\dir\nul" opens the NUL device), but writing via NT namespace (\\?\ prefix) bypasses that,
// creating a real file that normal Win32 apps (Explorer/cmd/Notepad) can see but cannot touch. Verified creator:
// Bun runtime node:fs relative writes (fs.writeFileSync("nul") writes a real file in cwd; Node itself
// and absolute paths hit the device) — Node ecosystem often misuses "nul" as Windows /dev/null,
// which models can trigger when running bun projects in workspaces; other NT-direct tools (some Rust CLIs, WSL) behave similarly.
//
// Three-layer defense (call sites):
//   1. Write blocking — workspace/boundary.ts (model write/mkdir), workspace/files.ts (rename),
//     backup/export.ts (staging sanitization, frozen behavior: prefix reserved names with _);
//   2. Origin sweep — workspace/files.ts sweepWorkspaceReservedNameArtifacts
//     (after bash tool + at start of each generation turn, sweeps workspace root top-level to self-heal leftovers);
//   3. Remediation — workspace/files.ts file panel list/preview/rename/delete use
//     windowsSafeFsPath via NT paths so reserved-name leftovers are visible, renameable, and deletable in the panel (unlike Explorer).

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

/** Bare name or with any extension (matches nul, nul.txt), case-insensitive. Shares rules with backup/export.ts
 *  staging sanitization (frozen behavior: Android backup contract). */
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

/** Exact set of bare names for sweeping (lowercase). Sweep only removes bare names: extension forms (e.g. nul.txt) can be
 *  valid files on modern Windows and risk false positives; bare-name files are guaranteed unusable by normal Win32 apps. */
const WINDOWS_RESERVED_BARE_NAMES: ReadonlySet<string> = new Set([
  "con", "prn", "aux", "nul",
  ...Array.from({ length: 9 }, (_, i) => `com${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `lpt${i + 1}`),
]);

/** Whether a filename (without path) is a Windows reserved device name (bare or with extension). Platform-independent predicate;
 *  callers decide whether to block per platform (nul is a valid filename on macOS/Linux). */
export function isWindowsReservedName(name: string): boolean {
  return WINDOWS_RESERVED_NAME_RE.test(name);
}

/**
 * On win32, convert an absolute path to \\?\ NT form — bypassing DOS device name parsing and MAX_PATH limits
 * so stat/read/rename/rm operate on the literal reserved-name file instead of the device. Returned unchanged on other platforms.
 * \\?\ paths do not normalize "."/"..", so resolve first; already-prefixed or relative paths (contract violation) are returned unchanged.
 */
export function windowsSafeFsPath(absolutePath: string): string {
  if (process.platform !== "win32") return absolutePath;
  if (absolutePath.startsWith("\\\\?\\") || !isAbsolute(absolutePath)) return absolutePath;
  const normalized = resolve(absolutePath);
  // NT long-path form for UNC paths (\\server\share) is \\?\UNC\server\share
  if (normalized.startsWith("\\\\")) return `\\\\?\\UNC\\${normalized.slice(2)}`;
  return `\\\\?\\${normalized}`;
}

/** Return NT-safe form if the path basename is a reserved device name, otherwise unchanged. One-line wrapper for
 *  name-based file panel operations: normal names untouched, reserved names automatically use NT paths. */
export function reservedNameSafeFsPath(absolutePath: string): string {
  return isWindowsReservedName(basename(absolutePath)) ? windowsSafeFsPath(absolutePath) : absolutePath;
}

/**
 * Sweep top-level bare reserved-name leftover files in a directory (non-recursive: created by commands run in this cwd;
 * deeper leftovers can be handled manually in the file panel). Files only, never directories (reserved-name dirs are unobserved and recursive
 * deletion carries asymmetric risk). Any per-item failure is silently skipped — sweeping is hygiene and must not interrupt workflows.
 * @returns List of actually deleted filenames (always empty outside win32).
 */
export function sweepWindowsReservedNames(dir: string): string[] {
  if (process.platform !== "win32") return [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!WINDOWS_RESERVED_BARE_NAMES.has(name.toLowerCase())) continue;
    const safePath = windowsSafeFsPath(join(dir, name));
    try {
      if (!statSync(safePath).isFile()) continue;
      rmSync(safePath, { force: true });
      if (!existsSync(safePath)) removed.push(name);
    } catch {
      // Ignore: concurrent deletion / permission errors; retry on next sweep
    }
  }
  return removed;
}
