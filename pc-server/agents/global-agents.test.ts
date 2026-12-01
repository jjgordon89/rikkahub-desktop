// agents/global-agents.test.ts — Behavior lock for global workspace instructions (pc-data/AGENTS.md, engine-neutral).
// Locks: candidate name order matches pi (AGENTS.md first, CLAUDE.md edited in place without creating a second file),
// exists=false with template when missing, exists=true with round-trip content after write, 512KB limit rejection.
// Injects isolated dir via *In parameters (matching json-store convention) — piAgentDir is a process-wide singleton,
// so other test files in the same process (e.g. resources.test.ts writing GLOBAL-INSTRUCTIONS) would pollute each other.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { readGlobalAgentsFileIn, writeGlobalAgentsFileIn, GLOBAL_AGENTS_TEMPLATE } = await import("./global-agents");

function freshDir(): string {
  return mkdtempSync(join(tmpdir(), "rkh-gagents-"));
}

describe("global-agents (pc-data/AGENTS.md, engine-neutral)", () => {
  test("missing file: exists=false, fileName suggests AGENTS.md, template present", () => {
    const dir = freshDir();
    try {
      const state = readGlobalAgentsFileIn(dir);
      expect(state).toMatchObject({ fileName: "AGENTS.md", exists: false, content: "" });
      expect(state.template).toBe(GLOBAL_AGENTS_TEMPLATE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("write creates canonical name with round-trip content; subsequent read has exists=true", () => {
    const dir = freshDir();
    try {
      writeGlobalAgentsFileIn(dir, "# My rules\n\nAlways answer in Chinese.");
      const state = readGlobalAgentsFileIn(dir);
      expect(state.exists).toBe(true);
      expect(state.fileName).toBe("AGENTS.md");
      expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toBe("# My rules\n\nAlways answer in Chinese.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("existing CLAUDE.md (in candidate order): reads and edits in place without creating a shadowed second file", () => {
    const dir = freshDir();
    try {
      writeFileSync(join(dir, "CLAUDE.md"), "legacy rules", "utf8");
      expect(readGlobalAgentsFileIn(dir)).toMatchObject({ fileName: "CLAUDE.md", exists: true, content: "legacy rules" });
      writeGlobalAgentsFileIn(dir, "edited rules");
      expect(readGlobalAgentsFileIn(dir)).toMatchObject({ fileName: "CLAUDE.md", content: "edited rules" });
      expect(existsSync(join(dir, "AGENTS.md"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects writes over 512KB without corrupting existing content", () => {
    const dir = freshDir();
    try {
      writeGlobalAgentsFileIn(dir, "base");
      expect(() => writeGlobalAgentsFileIn(dir, "x".repeat(512 * 1024 + 1))).toThrow(/512KB/);
      expect(readGlobalAgentsFileIn(dir).content).toBe("base");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("candidate exists but read fails (e.g. EBUSY): degrades as missing without throwing into generation", () => {
    const dir = freshDir();
    try {
      writeFileSync(join(dir, "AGENTS.md"), "content", "utf8");
      // Replace file with a directory so readFileSync throws EISDIR — simulates transient read failure like AV file lock.
      rmSync(join(dir, "AGENTS.md"));
      mkdirSync(join(dir, "AGENTS.md"));
      const state = readGlobalAgentsFileIn(dir);
      // statSync.isDirectory() already filters directories during candidate probe -> findGlobalContextFileIn skips it
      // and takes the "missing" branch. The real catch path is "file exists but unreadable" — permission bits are not
      // portable on Windows, so this at least locks that a directory does not throw.
      expect(state.exists).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
