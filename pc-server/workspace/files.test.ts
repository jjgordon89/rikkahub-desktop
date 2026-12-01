// workspace/files.test.ts — Unit tests for workspace file panel domain operations.

import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Workspace } from "../foundation/types";
import { WorkspaceBoundaryError } from "./boundary";
import { deleteWorkspaceEntry, listWorkspaceDir, previewWorkspaceFile, renameWorkspaceEntry, sweepWorkspaceReservedNameArtifacts } from "./files";
import { windowsSafeFsPath } from "../foundation/windows-names";

const host = mkdtempSync(join(tmpdir(), "rkh-files-"));
const root = join(host, "ws");
mkdirSync(join(root, "src"), { recursive: true });
writeFileSync(join(root, "readme.md"), "# hello");
writeFileSync(join(root, "src", "a.ts"), "export const a = 1;");
writeFileSync(join(root, "bin.dat"), Buffer.from([1, 0, 2, 0, 3]));
writeFileSync(join(host, "outside.txt"), "secret");

const workspace = { id: "w1", root } as Workspace;

describe("listWorkspaceDir", () => {
  test("lists directories first sorted by name with type and size", () => {
    const entries = listWorkspaceDir(workspace, "");
    expect(entries.map((e) => e.name)).toEqual(["src", "bin.dat", "readme.md"]);
    expect(entries[0]!.type).toBe("dir");
    expect(entries.find((e) => e.name === "readme.md")!.size).toBeGreaterThan(0);
  });

  test("rejects paths outside workspace root", () => {
    expect(() => listWorkspaceDir(workspace, "..")).toThrow(WorkspaceBoundaryError);
  });
});

describe("previewWorkspaceFile", () => {
  test("previews text file as text", async () => {
    const preview = await previewWorkspaceFile(workspace, "readme.md");
    expect(preview).toEqual({ kind: "text", text: "# hello", truncated: false, size: 7 });
  });

  test("treats files containing NUL bytes as binary", async () => {
    const preview = await previewWorkspaceFile(workspace, "bin.dat");
    expect(preview.kind).toBe("binary");
  });

  test("rejects directory and out-of-root previews", async () => {
    await expect(previewWorkspaceFile(workspace, "src")).rejects.toThrow("Not a file");
    await expect(previewWorkspaceFile(workspace, "../outside.txt")).rejects.toThrow(WorkspaceBoundaryError);
  });
});

describe("rename/delete", () => {
  test("renames within same directory, rejects separators and root", () => {
    writeFileSync(join(root, "old.txt"), "x");
    renameWorkspaceEntry(workspace, "old.txt", "new.txt");
    expect(existsSync(join(root, "new.txt"))).toBe(true);
    expect(() => renameWorkspaceEntry(workspace, "new.txt", "../escape.txt")).toThrow();
    expect(() => renameWorkspaceEntry(workspace, "", "anything")).toThrow("Cannot rename the workspace root");
  });

  test("deletes files and directories, rejects root", () => {
    writeFileSync(join(root, "src", "tmp.txt"), "x");
    deleteWorkspaceEntry(workspace, "src/tmp.txt");
    expect(existsSync(join(root, "src", "tmp.txt"))).toBe(false);
    expect(() => deleteWorkspaceEntry(workspace, "")).toThrow("Cannot delete the workspace root");
    expect(() => deleteWorkspaceEntry(workspace, "../outside.txt")).toThrow(WorkspaceBoundaryError);
    expect(existsSync(join(host, "outside.txt"))).toBe(true);
  });
});

describe("Windows reserved device-name artifact handling", () => {
  const onWindows = process.platform === "win32";

  test.if(onWindows)("literal nul artifact is listable, previewable, and deletable", async () => {
    await Bun.write(windowsSafeFsPath(join(root, "nul")), "stray-bytes");
    const entries = listWorkspaceDir(workspace, "");
    const nul = entries.find((e) => e.name === "nul");
    expect(nul?.type).toBe("file");
    expect(nul?.size).toBe(11);

    const preview = await previewWorkspaceFile(workspace, "nul");
    expect(preview).toEqual({ kind: "text", text: "stray-bytes", truncated: false, size: 11 });

    deleteWorkspaceEntry(workspace, "nul");
    expect(listWorkspaceDir(workspace, "").some((e) => e.name === "nul")).toBe(false);
  });

  test.if(onWindows)("rescues artifact via rename and rejects reserved target names", async () => {
    await Bun.write(windowsSafeFsPath(join(root, "nul")), "rescue-me");
    renameWorkspaceEntry(workspace, "nul", "rescued.txt");
    expect(readFileSync(join(root, "rescued.txt"), "utf-8")).toBe("rescue-me");

    expect(() => renameWorkspaceEntry(workspace, "rescued.txt", "con")).toThrow("reserved Windows device name");
    expect(() => renameWorkspaceEntry(workspace, "rescued.txt", "NUL.txt")).toThrow("reserved Windows device name");
    deleteWorkspaceEntry(workspace, "rescued.txt");
  });

  test.if(onWindows)("sweepWorkspaceReservedNameArtifacts removes top-level reserved-name artifacts", async () => {
    await Bun.write(windowsSafeFsPath(join(root, "nul")), "x");
    sweepWorkspaceReservedNameArtifacts(root);
    expect(listWorkspaceDir(workspace, "").some((e) => e.name === "nul")).toBe(false);
  });
});
