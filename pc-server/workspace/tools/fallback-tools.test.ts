// workspace/tools/fallback-tools.test.ts — grep/find/ls fallback tool regression (K3)
// Mounted only when bash is unavailable; backed by PC-native fs-walk + Bun.Glob + JS RegExp.
// Tests gitignore subset, output formatting, truncation notices, and boundary assertions.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createGrepTool } from "./grep";
import { createFindTool } from "./find";
import { createLsTool } from "./ls";
import {
  createBoundedFindOperations,
  createBoundedGrepOperations,
  createBoundedLsOperations,
  WorkspaceBoundaryError,
} from "../boundary";
import { workspaceToolNeedsApproval } from "../approval";
import type { ToolTextContent } from "./types";

// ----- Shared fixture tree -----
// root/
//   .gitignore        (ignored-dir/ and *.log, negated by !keep.log)
//   .hidden.txt       (dotfile, not ignored -> visible)
//   notes.md          ("alpha note")
//   data.log          (ignored by *.log)
//   keep.log          (negated -> visible)
//   binary.bin        (contains NUL -> skipped by grep)
//   src/app.ts        (alpha/beta lines)
//   src/util.js
//   ignored-dir/secret.txt ("alpha secret", whole dir ignored)
const root = mkdtempSync(join(tmpdir(), "rkh-fallback-"));
writeFileSync(join(root, ".gitignore"), "ignored-dir/\n*.log\n!keep.log\n");
writeFileSync(join(root, ".hidden.txt"), "hidden alpha\n");
writeFileSync(join(root, "notes.md"), "alpha note\n");
writeFileSync(join(root, "data.log"), "alpha in ignored log\n");
writeFileSync(join(root, "keep.log"), "alpha in kept log\n");
writeFileSync(join(root, "binary.bin"), Buffer.from([0x61, 0x00, 0x61, 0x6c, 0x70, 0x68, 0x61]));
mkdirSync(join(root, "src"));
writeFileSync(join(root, "src", "app.ts"), "const alpha = 1;\nconst beta = 2;\n");
writeFileSync(join(root, "src", "util.js"), "// util\n");
mkdirSync(join(root, "ignored-dir"));
writeFileSync(join(root, "ignored-dir", "secret.txt"), "alpha secret\n");

function textOf(result: { content: Array<{ type: string }> }): string {
  return (result.content.filter((c) => c.type === "text") as ToolTextContent[]).map((c) => c.text).join("\n");
}

describe("ls (fallback)", () => {
  test("lexicographical sort + trailing / for dirs + includes dotfiles", async () => {
    const tool = createLsTool(root);
    const text = textOf(await tool.execute({}));
    const lines = text.split("\n");
    expect(lines).toContain("src/");
    expect(lines).toContain(".hidden.txt");
    expect(lines).toContain("data.log"); // ls ignores gitignore (pi semantics)
    expect(lines.indexOf(".gitignore")).toBeLessThan(lines.indexOf("notes.md"));
  });

  test("entry limit truncation notice", async () => {
    const tool = createLsTool(root);
    const result = await tool.execute({ limit: 2 });
    expect(textOf(result)).toContain("2 entries limit reached. Use limit=4 for more");
    expect(result.details?.entryLimitReached).toBe(2);
  });

  test("errors on non-directory or missing path", async () => {
    const tool = createLsTool(root);
    await expect(tool.execute({ path: "notes.md" })).rejects.toThrow("Not a directory");
    await expect(tool.execute({ path: "missing-dir" })).rejects.toThrow("Path not found");
  });
});

describe("find (fallback)", () => {
  test("basename pattern matches at any depth", async () => {
    const tool = createFindTool(root);
    const text = textOf(await tool.execute({ pattern: "*.ts" }));
    expect(text).toBe("src/app.ts");
  });

  test("pattern with / matches full relative path", async () => {
    const tool = createFindTool(root);
    const text = textOf(await tool.execute({ pattern: "src/*.js" }));
    expect(text).toBe("src/util.js");
  });

  test("gitignore: ignore and negation", async () => {
    const tool = createFindTool(root);
    const text = textOf(await tool.execute({ pattern: "*.log" }));
    expect(text).toContain("keep.log");
    expect(text).not.toContain("data.log");
    const dirText = textOf(await tool.execute({ pattern: "secret*" }));
    expect(dirText).toBe("No files found matching pattern");
  });

  test("directory match has trailing / + result limit notice", async () => {
    const tool = createFindTool(root);
    expect(textOf(await tool.execute({ pattern: "src" }))).toBe("src/");
    const limited = await tool.execute({ pattern: "*", limit: 3 });
    expect(textOf(limited)).toContain("3 results limit reached. Use limit=6 for more");
  });
});

describe("grep (fallback)", () => {
  test("match format path:line: text + gitignore + skips binary files", async () => {
    const tool = createGrepTool(root);
    const text = textOf(await tool.execute({ pattern: "alpha" }));
    expect(text).toContain("src/app.ts:1: const alpha = 1;");
    expect(text).toContain("keep.log:1: alpha in kept log");
    expect(text).not.toContain("secret");
    expect(text).not.toContain("data.log");
    expect(text).not.toContain("binary.bin");
  });

  test("context line format path-line- text", async () => {
    const tool = createGrepTool(root);
    const text = textOf(await tool.execute({ pattern: "alpha", path: "src", context: 1 }));
    expect(text).toContain("app.ts:1: const alpha = 1;");
    expect(text).toContain("app.ts-2- const beta = 2;");
  });

  test("literal/ignoreCase/glob filtering", async () => {
    const tool = createGrepTool(root);
    expect(textOf(await tool.execute({ pattern: "ALPHA NOTE", ignoreCase: true }))).toContain("notes.md:1:");
    expect(textOf(await tool.execute({ pattern: "alpha = 1;", literal: true }))).toContain("src/app.ts:1:");
    const filtered = textOf(await tool.execute({ pattern: "alpha", glob: "*.md" }));
    expect(filtered).toContain("notes.md:1:");
    expect(filtered).not.toContain("app.ts");
  });

  test("no matches / invalid regex / limit notice", async () => {
    const tool = createGrepTool(root);
    expect(textOf(await tool.execute({ pattern: "zzz-nothing" }))).toBe("No matches found");
    await expect(tool.execute({ pattern: "([" })).rejects.toThrow("Invalid regex pattern");
    const limited = await tool.execute({ pattern: "alpha", limit: 1 });
    expect(textOf(limited)).toContain("1 matches limit reached");
    expect(limited.details?.matchLimitReached).toBe(1);
  });

  test("single-file search (path points to file)", async () => {
    const tool = createGrepTool(root);
    const text = textOf(await tool.execute({ pattern: "beta", path: "src/app.ts" }));
    expect(text).toBe("app.ts:2: const beta = 2;");
  });
});

describe("bounded Operations (boundary assertions)", () => {
  test("out-of-bounds path in grep/find/ls -> WorkspaceBoundaryError", async () => {
    const outside = join(root, "..");
    const grep = createGrepTool(root, { operations: createBoundedGrepOperations(root) });
    await expect(grep.execute({ pattern: "x", path: outside })).rejects.toThrow(WorkspaceBoundaryError);
    const find = createFindTool(root, { operations: createBoundedFindOperations(root) });
    await expect(find.execute({ pattern: "*", path: outside })).rejects.toThrow(WorkspaceBoundaryError);
    const ls = createLsTool(root, { operations: createBoundedLsOperations(root) });
    await expect(ls.execute({ path: outside })).rejects.toThrow(WorkspaceBoundaryError);
  });

  test("in-bounds operations succeed under bounded ops", async () => {
    const grep = createGrepTool(root, { operations: createBoundedGrepOperations(root) });
    expect(textOf(await grep.execute({ pattern: "beta", path: "src" }))).toContain("app.ts:2:");
    const ls = createLsTool(root, { operations: createBoundedLsOperations(root) });
    expect(textOf(await ls.execute({ path: "src" }))).toContain("app.ts");
  });
});

describe("approval matrix (read-only tools never require approval)", () => {
  test("grep/find/ls never require approval under any preset", () => {
    for (const tool of ["grep", "find", "ls"] as const) {
      for (const preset of ["confirm_each", "balanced", "full_access"] as const) {
        expect(workspaceToolNeedsApproval(tool, preset)).toBe(false);
      }
    }
    expect(workspaceToolNeedsApproval("bash", "confirm_each")).toBe(true);
  });
});
