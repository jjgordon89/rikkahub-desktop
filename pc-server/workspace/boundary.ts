// workspace/boundary.ts — Workspace path boundary and size limits (M1-3)
//
// Wraps file tool Operations so every filesystem call checks assertInsideWorkspace.
// Validation semantics:
// - realpath must have the realpathed workspace root + separator as prefix (rejects sibling dirs like C:\ws2);
// - for non-existent targets (new files/dirs), resolves the deepest existing ancestor to catch symlink escapes;
// - case-insensitive comparison on Windows;
// - symlinks pointing outside the workspace are rejected.
//
// Hard limits (aligned with Android WorkspaceTools): read 512KB, write 2MB.

import { realpathSync } from "node:fs";
import { constants } from "node:fs";
import { access as fsAccess, mkdir as fsMkdir, readdir as fsReaddir, readFile as fsReadFile, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isWindowsReservedName } from "../foundation/windows-names";
import type { ReadOperations } from "./tools/read";
import type { WriteOperations } from "./tools/write";
import type { EditOperations } from "./tools/edit";
import type { GrepOperations } from "./tools/grep";
import type { FindOperations } from "./tools/find";
import type { LsOperations } from "./tools/ls";
import { detectSupportedImageMimeTypeFromFile } from "./tools/mime";
import { formatSize } from "./tools/truncate";

export const READ_HARD_LIMIT_BYTES = 512 * 1024; // 512KB read limit
export const WRITE_HARD_LIMIT_BYTES = 2 * 1024 * 1024; // 2MB write limit

/** Resolve realpath; for non-existent targets, realpath the deepest existing ancestor and re-append tail. */
function canonicalizeWithNonexistentTail(path: string): string {
  let current = path;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        // Reached filesystem root without finding an existing dir; return joined path for prefix check to reject
        return tail.length === 0 ? current : join(current, ...tail.slice().reverse());
      }
      tail.push(basename(current));
      current = parent;
    }
  }
}

function comparablePath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export class WorkspaceBoundaryError extends Error {
  constructor(path: string, root: string) {
    // Model-facing message: stop immediately on out-of-bounds access
    super(`Access denied: path resolves outside the workspace boundary. Workspace root: ${root}. Requested: ${path}. Only paths inside the workspace can be accessed.`);
    this.name = "WorkspaceBoundaryError";
  }
}

/**
 * Assert that an absolute path is inside the workspace root and return its realpathed safe path.
 * @param absolutePath Absolute path resolved by tool core (may contain symlinks or missing tail)
 * @param root Workspace boundary root (absolute path)
 */
export function assertInsideWorkspace(absolutePath: string, root: string): string {
  if (absolutePath.includes("\0")) throw new WorkspaceBoundaryError(absolutePath, root);
  const canonicalRoot = canonicalizeWithNonexistentTail(root);
  const canonicalTarget = canonicalizeWithNonexistentTail(absolutePath);
  const rootCmp = comparablePath(canonicalRoot);
  const targetCmp = comparablePath(canonicalTarget);
  // Prefix must include separator: allow root itself, reject sibling dirs (C:\ws vs C:\ws2)
  if (targetCmp !== rootCmp && !targetCmp.startsWith(rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep)) {
    throw new WorkspaceBoundaryError(absolutePath, root);
  }
  return canonicalTarget;
}

/** Size gate before reading: rejects oversized files and guides model to read in chunks via bash. */
async function readWithHardLimit(safePath: string, displayPath: string): Promise<Buffer> {
  const stat = await fsStat(safePath);
  if (stat.size > READ_HARD_LIMIT_BYTES) {
    throw new Error(
      `File is ${formatSize(stat.size)}, exceeds the ${formatSize(READ_HARD_LIMIT_BYTES)} read limit. Use bash to inspect it in slices, for example: sed -n '1,200p' ${displayPath} or head -c ${READ_HARD_LIMIT_BYTES} ${displayPath}`,
    );
  }
  return fsReadFile(safePath);
}

/** Bounded Operations for write tool: boundary assertion + 2MB write limit (including mkdir). */
export function createBoundedWriteOperations(root: string): WriteOperations {
  return {
    // Async wrapper: converts sync throws from boundary assertions into rejected promises
    writeFile: async (absolutePath, content) => writeWithHardLimit(assertInsideWorkspace(absolutePath, root), content, "Content"),
    mkdir: async (dir) => {
      await fsMkdir(assertNotWindowsReservedName(assertInsideWorkspace(dir, root)), { recursive: true });
    },
  };
}

/** Bounded Operations for edit tool: 512KB read limit + 2MB write limit. */
export function createBoundedEditOperations(root: string): EditOperations {
  return {
    readFile: (absolutePath) => readWithHardLimit(assertInsideWorkspace(absolutePath, root), absolutePath),
    writeFile: async (absolutePath, content) => {
      const safePath = assertInsideWorkspace(absolutePath, root);
      await writeWithHardLimit(safePath, content, "Edited content");
    },
    access: (absolutePath) => fsAccess(assertInsideWorkspace(absolutePath, root), constants.R_OK | constants.W_OK),
  };
}

// ----- Wide-boundary Operations (approved out-of-workspace writes / full_access) -----
// No path blacklist under wide boundary; only the 2MB size limit and reserved device-name guard remain.
// systemDenyDirs() is retained for folder-workspace root validation in index.ts.

/** Platform OS system directories (normalized absolute paths), used only for workspace root validation in index.ts. */
export function systemDenyDirs(): string[] {
  if (process.platform === "win32") {
    return [
      process.env.SystemRoot || String.raw`C:\Windows`,
      process.env.ProgramFiles || String.raw`C:\Program Files`,
      process.env["ProgramFiles(x86)"] || String.raw`C:\Program Files (x86)`,
      process.env.ProgramData || String.raw`C:\ProgramData`,
    ].map((dir) => resolve(dir));
  }
  return ["/etc", "/usr", "/bin", "/sbin", "/lib", "/boot", "/dev", "/proc", "/sys", "/var", "/System", "/Library"].map((dir) => resolve(dir));
}

/** Wide-boundary write assertion: allows in-workspace and out-of-workspace paths (no blacklist); size gate still applies. */
export function assertWideWritablePath(absolutePath: string, root: string): string {
  try {
    return assertInsideWorkspace(absolutePath, root);
  } catch (err) {
    if (!(err instanceof WorkspaceBoundaryError)) throw err;
  }
  return canonicalizeWithNonexistentTail(absolutePath);
}

/** Block writes to Windows reserved device names (e.g. NUL, CON). On Win32 these silently sink
 *  writes or create undeletable files. Active only on win32; reads are unrestricted. */
function assertNotWindowsReservedName(safePath: string): string {
  if (process.platform === "win32") {
    const name = basename(safePath);
    if (isWindowsReservedName(name)) {
      throw new Error(
        `"${name}" is a reserved Windows device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9). Writing to it goes to a device, not a file. Choose a different name.`,
      );
    }
  }
  return safePath;
}

async function writeWithHardLimit(safePath: string, content: string, what: string): Promise<void> {
  assertNotWindowsReservedName(safePath);
  const bytes = Buffer.byteLength(content, "utf-8");
  if (bytes > WRITE_HARD_LIMIT_BYTES) {
    throw new Error(
      `${what} is ${formatSize(bytes)}, exceeds the ${formatSize(WRITE_HARD_LIMIT_BYTES)} write limit. Write the file in smaller pieces (write a first chunk, then append with bash >> redirection).`,
    );
  }
  await fsWriteFile(safePath, content, "utf-8");
}

/** Wide-boundary read Operations (all presets): no path restriction, 512KB read limit still applies. */
export function createWideReadOperations(): ReadOperations {
  return {
    readFile: (absolutePath) => readWithHardLimit(canonicalizeWithNonexistentTail(absolutePath), absolutePath),
    access: (absolutePath) => fsAccess(absolutePath, constants.R_OK),
    detectImageMimeType: (absolutePath) => detectSupportedImageMimeTypeFromFile(absolutePath),
  };
}

/** Wide-boundary write Operations (approved out-of-workspace / full_access): no path blacklist, 2MB limit still applies. */
export function createWideWriteOperations(root: string): WriteOperations {
  return {
    writeFile: async (absolutePath, content) => writeWithHardLimit(assertWideWritablePath(absolutePath, root), content, "Content"),
    mkdir: async (dir) => {
      await fsMkdir(assertNotWindowsReservedName(assertWideWritablePath(dir, root)), { recursive: true });
    },
  };
}

/** Wide-boundary edit Operations (approved out-of-workspace / full_access). */
export function createWideEditOperations(root: string): EditOperations {
  return {
    readFile: (absolutePath) => readWithHardLimit(canonicalizeWithNonexistentTail(absolutePath), absolutePath),
    writeFile: async (absolutePath, content) => writeWithHardLimit(assertWideWritablePath(absolutePath, root), content, "Edited content"),
    access: (absolutePath) => fsAccess(absolutePath, constants.R_OK | constants.W_OK),
  };
}

// ----- Bounded Operations for fallback search tools (grep/find/ls when bash is unavailable) -----
// All three are read-only and do not follow symlinks; assertions guard the caller-supplied path parameter.

/** exists semantics: missing inside workspace -> false; out-of-bounds -> throw boundary error. */
async function boundedExists(absolutePath: string, root: string): Promise<boolean> {
  const safePath = assertInsideWorkspace(absolutePath, root);
  try {
    await fsAccess(safePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Bounded Operations for ls tool: exists/stat/readdir all check workspace boundary. */
export function createBoundedLsOperations(root: string): LsOperations {
  return {
    exists: (absolutePath) => boundedExists(absolutePath, root),
    stat: (absolutePath) => fsStat(assertInsideWorkspace(absolutePath, root)),
    readdir: (absolutePath) => fsReaddir(assertInsideWorkspace(absolutePath, root)),
  };
}

/** Bounded Operations for find tool: checks search root against workspace boundary. */
export function createBoundedFindOperations(root: string): FindOperations {
  return {
    exists: (absolutePath) => boundedExists(absolutePath, root),
  };
}

/** Bounded Operations for grep tool: engine handles file size limits; this enforces path boundary. */
export function createBoundedGrepOperations(root: string): GrepOperations {
  return {
    isDirectory: async (absolutePath) => (await fsStat(assertInsideWorkspace(absolutePath, root))).isDirectory(),
    readFile: (absolutePath) => fsReadFile(assertInsideWorkspace(absolutePath, root)),
    statSize: async (absolutePath) => (await fsStat(assertInsideWorkspace(absolutePath, root))).size,
  };
}
