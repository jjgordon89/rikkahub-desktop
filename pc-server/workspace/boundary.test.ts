// workspace/boundary.test.ts — Path boundary & size limit unit tests (M1-3)
// Covers: ../ traversal, absolute paths, symlink escapes, Windows sibling dirs,
// non-existent tails (new files), size gates (512KB read / 2MB write), and full tool pipeline.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";

import {
  assertInsideWorkspace,
  createBoundedEditOperations,
  createBoundedWriteOperations,
  createWideReadOperations,
  createWideWriteOperations,
  READ_HARD_LIMIT_BYTES,
  WorkspaceBoundaryError,
  WRITE_HARD_LIMIT_BYTES,
} from "./boundary";
import { createReadTool } from "./tools/read";
import { createWriteTool } from "./tools/write";
import { createEditTool } from "./tools/edit";

const host = mkdtempSync(join(tmpdir(), "rkh-boundary-"));
const root = join(host, "ws");
const outside = join(host, "outside");
mkdirSync(root, { recursive: true });
mkdirSync(outside, { recursive: true });
writeFileSync(join(root, "inside.txt"), "inside content");
writeFileSync(join(outside, "secret.txt"), "secret");

/** Symlinks may require Developer Mode on Windows; run symlink tests only if permitted. */
function canSymlink(): boolean {
  try {
    const probe = join(host, `probe-${Date.now()}`);
    symlinkSync(outside, probe, "junction");
    return true;
  } catch {
    return false;
  }
}
const symlinkOk = canSymlink();

describe("assertInsideWorkspace", () => {
  test("allows in-workspace paths (realpathed) and root itself", () => {
    expect(assertInsideWorkspace(join(root, "inside.txt"), root)).toContain("inside.txt");
    expect(() => assertInsideWorkspace(root, root)).not.toThrow();
  });

  test("rejects ../ traversal", () => {
    expect(() => assertInsideWorkspace(resolve(root, "..", "outside", "secret.txt"), root))
      .toThrow(WorkspaceBoundaryError);
    expect(() => assertInsideWorkspace(resolve(root, "sub", "..", "..", "escape.txt"), root))
      .toThrow(WorkspaceBoundaryError);
  });

  test("rejects out-of-workspace absolute paths (including system root)", () => {
    expect(() => assertInsideWorkspace(join(outside, "secret.txt"), root)).toThrow(WorkspaceBoundaryError);
    expect(() => assertInsideWorkspace(parse(root).root, root)).toThrow(WorkspaceBoundaryError);
  });

  test("rejects sibling prefix directories (prefix must include separator)", () => {
    const sibling = `${root}2`;
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "x.txt"), "x");
    expect(() => assertInsideWorkspace(join(sibling, "x.txt"), root)).toThrow(WorkspaceBoundaryError);
  });

  test("checks non-existent tail via deepest existing ancestor", () => {
    expect(() => assertInsideWorkspace(join(root, "new-dir", "new-file.txt"), root)).not.toThrow();
    expect(() => assertInsideWorkspace(join(outside, "new-dir", "new-file.txt"), root)).toThrow(WorkspaceBoundaryError);
  });

  test.if(symlinkOk)("rejects symlink inside workspace pointing outside", () => {
    const link = join(root, "escape-link");
    symlinkSync(outside, link, "junction");
    expect(() => assertInsideWorkspace(join(link, "secret.txt"), root)).toThrow(WorkspaceBoundaryError);
    expect(() => assertInsideWorkspace(link, root)).toThrow(WorkspaceBoundaryError);
  });

  test("rejects paths containing NUL bytes", () => {
    expect(() => assertInsideWorkspace(join(root, "a\0b"), root)).toThrow(WorkspaceBoundaryError);
  });

  test("Windows case-insensitivity does not falsely reject case variants", () => {
    if (process.platform !== "win32") return;
    const upper = join(root.toUpperCase(), "inside.txt");
    expect(() => assertInsideWorkspace(upper, root)).not.toThrow();
  });
});

describe("wide-boundary Operations", () => {
  const skills = join(host, "skills");
  mkdirSync(join(skills, "demo"), { recursive: true });
  writeFileSync(join(skills, "demo", "SKILL.md"), "# demo skill");

  test("wide read allows any path; strict write/edit still reject outside root", async () => {
    const readOps = createWideReadOperations();
    const text = await readOps.readFile(join(skills, "demo", "SKILL.md"));
    expect(text.toString()).toContain("demo skill");
    const outsideFile = join(outside, "readable.txt");
    writeFileSync(outsideFile, "outside-data");
    expect((await readOps.readFile(outsideFile)).toString()).toContain("outside-data");
    const writeOps = createBoundedWriteOperations(root);
    await expect(writeOps.writeFile(join(skills, "demo", "SKILL.md"), "overwrite")).rejects.toThrow(WorkspaceBoundaryError);
    const editOps = createBoundedEditOperations(root);
    // readFile throws synchronously on assert; wrap as rejected promise
    await expect(Promise.resolve().then(() => editOps.readFile(join(skills, "demo", "SKILL.md")))).rejects.toThrow(WorkspaceBoundaryError);
  });

  test("wide write allows in-workspace, out-of-workspace, pc-data, and system dirs", async () => {
    // Regression: wide boundary has no path blacklist; size gate still applies.
    const { dataDir } = await import("../foundation/paths");
    const wsRoot = join(dataDir, "workspaces", "wide-test", "files");
    mkdirSync(wsRoot, { recursive: true });
    const wideOps = createWideWriteOperations(wsRoot);
    await wideOps.writeFile(join(wsRoot, "in-zone.txt"), "in");
    expect(readFileSync(join(wsRoot, "in-zone.txt"), "utf8")).toBe("in");
    await wideOps.writeFile(join(outside, "out-zone.txt"), "out");
    expect(readFileSync(join(outside, "out-zone.txt"), "utf8")).toBe("out");
    // pc-data: no longer blocked; write to test-only subdir
    const dataTarget = join(dataDir, "workspaces", "wide-test", "appdata-ok.txt");
    await wideOps.writeFile(dataTarget, "x");
    expect(readFileSync(dataTarget, "utf8")).toBe("x");
    // System dirs: no longer blocked; verify with temp-redirected path without touching real OS dirs.
    const sysTarget = process.platform === "win32"
      ? join(process.env.SystemRoot ?? String.raw`C:\Windows`, "Temp", "rkh-wide-ok.txt")
      : "/tmp/rkh-wide-ok.txt";
    await wideOps.writeFile(sysTarget, "x");
    expect(readFileSync(sysTarget, "utf8")).toBe("x");
  });
});

describe("size gates", () => {
  test("512KB read limit: rejects oversized file and suggests bash", async () => {
    const big = join(root, "big.txt");
    writeFileSync(big, Buffer.alloc(READ_HARD_LIMIT_BYTES + 1, 0x61));
    const ops = createWideReadOperations();
    await expect(ops.readFile(big)).rejects.toThrow("read limit");
    // Within limit reads normally
    const ok = await ops.readFile(join(root, "inside.txt"));
    expect(ok.toString()).toBe("inside content");
  });

  test("2MB write limit: rejects oversized content", async () => {
    const ops = createBoundedWriteOperations(root);
    await expect(ops.writeFile(join(root, "big-write.txt"), "x".repeat(WRITE_HARD_LIMIT_BYTES + 1)))
      .rejects.toThrow("write limit");
  });
});

describe("full tool pipeline (pi core + bounded Operations)", () => {
  test("read: allows inside & outside workspace; missing file reports normal error", async () => {
    const tool = createReadTool(root, { operations: createWideReadOperations() });
    const ok = await tool.execute({ path: "inside.txt" });
    expect(ok.content[0]).toEqual({ type: "text", text: "inside content" });
    const out = await tool.execute({ path: "../outside/secret.txt" });
    expect(out.content[0]).toEqual({ type: "text", text: "secret" });
    // Missing file reports normal not-found rather than boundary error
    await expect(tool.execute({ path: "../outside/missing.txt" })).rejects.toThrow(/no such file|not found|ENOENT/i);
  });

  test("write: rejects out-of-workspace absolute path without creating dirs", async () => {
    const tool = createWriteTool(root, { operations: createBoundedWriteOperations(root) });
    await expect(tool.execute({ path: join(outside, "evil/pwn.txt"), content: "x" })).rejects.toThrow("Access denied");
    const ok = await tool.execute({ path: "sub/ok.txt", content: "fine" });
    expect(ok.content[0].type).toBe("text");
  });

  test("edit: rejects out-of-workspace file", async () => {
    const tool = createEditTool(root, { operations: createBoundedEditOperations(root) });
    await expect(tool.execute({ path: join(outside, "secret.txt"), edits: [{ oldText: "secret", newText: "x" }] }))
      .rejects.toThrow(/Access denied|Could not edit/);
  });
});

describe("Windows reserved device name write block", () => {
  const onWindows = process.platform === "win32";

  test.if(onWindows)("write/edit/mkdir reject reserved names (including with extension); normal names allowed", async () => {
    const ops = createBoundedWriteOperations(root);
    await expect(ops.writeFile(join(root, "nul"), "x")).rejects.toThrow("reserved Windows device name");
    await expect(ops.writeFile(join(root, "CON.log"), "x")).rejects.toThrow("reserved Windows device name");
    await expect(ops.mkdir(join(root, "lpt1"))).rejects.toThrow("reserved Windows device name");

    const editOps = createBoundedEditOperations(root);
    await expect(editOps.writeFile(join(root, "com3.txt"), "x")).rejects.toThrow("reserved Windows device name");

    await ops.writeFile(join(root, "reserved-ok.txt"), "fine");
    expect(readFileSync(join(root, "reserved-ok.txt"), "utf-8")).toBe("fine");
  });

  test.if(onWindows)("wide write also rejects reserved device names", async () => {
    const wide = createWideWriteOperations(root);
    await expect(wide.writeFile(join(root, "aux"), "x")).rejects.toThrow("reserved Windows device name");
    await expect(wide.mkdir(join(root, "prn"))).rejects.toThrow("reserved Windows device name");
  });

  test.if(!onWindows)("non-win32 platforms allow nul as a normal filename", async () => {
    const ops = createBoundedWriteOperations(root);
    await ops.writeFile(join(root, "nul"), "posix-ok");
    expect(readFileSync(join(root, "nul"), "utf-8")).toBe("posix-ok");
  });
});
