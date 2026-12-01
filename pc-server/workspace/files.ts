// workspace/files.ts — Workspace file panel domain operations (browse, preview, rename, delete, reveal).
// Shares assertInsideWorkspace boundary checks with AI tools; rel paths from frontend are untrusted.

import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import type { Workspace } from "../foundation/types";
import { isWindowsReservedName, reservedNameSafeFsPath, sweepWindowsReservedNames } from "../foundation/windows-names";
import { reportError } from "../observability/app-errors";
import { assertInsideWorkspace, READ_HARD_LIMIT_BYTES } from "./boundary";
import { detectSupportedImageMimeTypeFromFile } from "./tools/mime";

export interface WorkspaceFileEntry {
  name: string;
  type: "file" | "dir";
  size: number;
  modifiedAt: number;
}

export type WorkspaceFilePreview =
  | { kind: "text"; text: string; truncated: boolean; size: number }
  | { kind: "image"; dataUrl: string; size: number }
  | { kind: "binary"; size: number };

const IMAGE_PREVIEW_LIMIT_BYTES = 10 * 1024 * 1024;

/** Resolve relative path inside workspace root (empty string = root). */
function resolveInside(workspace: Workspace, relPath: string): string {
  return assertInsideWorkspace(join(workspace.root, relPath), workspace.root);
}

export function listWorkspaceDir(workspace: Workspace, relPath: string): WorkspaceFileEntry[] {
  const dir = resolveInside(workspace, relPath);
  const entries: WorkspaceFileEntry[] = [];
  for (const name of readdirSync(dir)) {
    try {
      // Stat reserved device names (e.g. nul) via NT path so they remain visible in the file panel.
      const stats = statSync(reservedNameSafeFsPath(join(dir, name)));
      entries.push({
        name,
        type: stats.isDirectory() ? "dir" : "file",
        size: stats.isDirectory() ? 0 : stats.size,
        modifiedAt: stats.mtimeMs,
      });
    } catch {
      // Skip racy-deleted or permission-denied entries
    }
  }
  return entries.sort((a, b) => (a.type !== b.type ? (a.type === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
}

/** Read preview slice: use node:fs for normal paths and Bun.file for NT-prefixed reserved-name paths. */
async function readPreviewBuffer(fsPath: string): Promise<Buffer> {
  if (!fsPath.startsWith("\\\\?\\")) return readFileSync(fsPath);
  return Buffer.from(await Bun.file(fsPath).arrayBuffer());
}

/** Treat as binary if first 8KB contains a NUL byte. */
function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

export async function previewWorkspaceFile(workspace: Workspace, relPath: string): Promise<WorkspaceFilePreview> {
  const path = resolveInside(workspace, relPath);
  // Use NT path for Windows reserved-name files across stat/mime/read.
  const fsPath = reservedNameSafeFsPath(path);
  const stats = statSync(fsPath);
  if (!stats.isFile()) throw new Error("Not a file");
  const imageMime = await detectSupportedImageMimeTypeFromFile(fsPath);
  if (imageMime) {
    if (stats.size > IMAGE_PREVIEW_LIMIT_BYTES) return { kind: "binary", size: stats.size };
    return { kind: "image", dataUrl: `data:${imageMime};base64,${(await readPreviewBuffer(fsPath)).toString("base64")}`, size: stats.size };
  }
  const truncated = stats.size > READ_HARD_LIMIT_BYTES;
  const buffer = await readPreviewBuffer(fsPath);
  if (looksBinary(buffer)) return { kind: "binary", size: stats.size };
  const slice = truncated ? buffer.subarray(0, READ_HARD_LIMIT_BYTES) : buffer;
  return { kind: "text", text: slice.toString("utf-8"), truncated, size: stats.size };
}

function assertValidEntryName(name: string): void {
  if (!name || name === "." || name === "..") throw new Error("Invalid name");
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) throw new Error("Name must not contain path separators");
  // Reject Windows reserved device names as rename targets.
  if (process.platform === "win32" && isWindowsReservedName(name)) {
    throw new Error("Name is a reserved Windows device name (CON, PRN, AUX, NUL, COM1-9, LPT1-9)");
  }
}

export function renameWorkspaceEntry(workspace: Workspace, relPath: string, newName: string): void {
  assertValidEntryName(newName);
  const path = resolveInside(workspace, relPath);
  if (comparable(path) === comparable(workspace.root)) throw new Error("Cannot rename the workspace root");
  const target = join(dirname(path), newName);
  assertInsideWorkspace(target, workspace.root);
  // Use NT-safe source path so reserved-name artifacts can be rescued via rename.
  renameSync(reservedNameSafeFsPath(path), target);
}

export function deleteWorkspaceEntry(workspace: Workspace, relPath: string): void {
  const path = resolveInside(workspace, relPath);
  if (comparable(path) === comparable(workspace.root)) throw new Error("Cannot delete the workspace root");
  // Delete reserved-name artifacts via NT path so rmSync does not silently fail with ENOENT.
  rmSync(reservedNameSafeFsPath(path), { recursive: true, force: true });
}

function comparable(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

// ---- AGENTS.md (project-level workspace instructions) ----

/** Candidate project context filenames in precedence order; defaults to AGENTS.md when none exist. */
const PROJECT_CONTEXT_CANDIDATES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

const AGENTS_FILE_MAX_BYTES = 512 * 1024;

/** Default template for creating AGENTS.md. */
export const DEFAULT_AGENTS_TEMPLATE = `# AGENTS.md

Project-specific instructions for the AI agent working in this workspace.

## Overview

(Describe what this project is and what the agent should know about it.)

## Conventions

- (Coding style, naming, directory layout, tools to prefer or avoid...)

## Boundaries

- (Things the agent must not touch or change without asking.)
`;

export interface WorkspaceAgentsFile {
  /** Existing candidate filename, or "AGENTS.md" if none exists yet. */
  fileName: string;
  exists: boolean;
  content: string;
  /** Default template for creating a new file in the UI. */
  template: string;
}

function findProjectContextFile(workspace: Workspace): string | null {
  for (const name of PROJECT_CONTEXT_CANDIDATES) {
    const path = join(workspace.root, name);
    try {
      if (statSync(path).isFile()) return name;
    } catch {
      // Missing or unreadable; try next candidate
    }
  }
  return null;
}

export function readWorkspaceAgentsFile(workspace: Workspace): WorkspaceAgentsFile {
  const found = findProjectContextFile(workspace);
  if (!found) return { fileName: "AGENTS.md", exists: false, content: "", template: DEFAULT_AGENTS_TEMPLATE };
  const path = resolveInside(workspace, found);
  return {
    fileName: found,
    exists: true,
    content: readFileSync(path, "utf-8"),
    template: DEFAULT_AGENTS_TEMPLATE,
  };
}

export function writeWorkspaceAgentsFile(workspace: Workspace, content: string): WorkspaceAgentsFile {
  if (Buffer.byteLength(content, "utf-8") > AGENTS_FILE_MAX_BYTES) {
    throw new Error("AGENTS.md is too large (limit 512KB)");
  }
  // Write to the active candidate file in place, or create AGENTS.md if none exists.
  const fileName = findProjectContextFile(workspace) ?? "AGENTS.md";
  const path = assertInsideWorkspace(join(workspace.root, fileName), workspace.root);
  writeFileSync(path, content, "utf-8");
  return { fileName, exists: true, content, template: DEFAULT_AGENTS_TEMPLATE };
}

/** Reveal target in the OS file manager (local desktop app). */
export function revealWorkspaceEntry(workspace: Workspace, relPath: string): void {
  const path = resolveInside(workspace, relPath);
  if (process.platform === "win32") {
    // Pass /select argument intact to explorer
    spawn("explorer.exe", [`/select,${path}`], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", ["-R", path], { detached: true, stdio: "ignore" }).unref();
  } else {
    // Linux lacks a universal select protocol; open parent directory instead
    const dir = statSync(path).isDirectory() ? path : dirname(path);
    spawn("xdg-open", [dir], { detached: true, stdio: "ignore" }).unref();
  }
}
// ---- Windows reserved device-name artifact sweep ----

/** Sweep top-level Windows reserved device-name artifacts in workspace root and log a warning. */
export function sweepWorkspaceReservedNameArtifacts(dir: string): void {
  const removed = sweepWindowsReservedNames(dir);
  if (removed.length > 0) {
    reportError(
      "workspace",
      "warn",
      `Cleaned up Windows reserved device-name artifact(s): ${removed.join(", ")} (typically created by native tools writing to nul; cannot be deleted in Explorer)`,
      undefined,
      "reserved_name_artifacts_swept",
      { dir, removed: removed.join(",") },
    );
  }
}
