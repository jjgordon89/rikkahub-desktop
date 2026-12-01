// tools/skills-copy.test.ts — Tests for copySkillTree (full directory tree copy + frontmatter name update + pi naming rules).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-skillcopy-test-"));

const { skillsDir } = await import("../foundation/paths");
const { copySkillTree } = await import("./skills");

function makeSkillTree(name: string, skillMd: string, extras: Array<[string, string]> = []): void {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(join(skillsDir, name, "SKILL.md"), skillMd, "utf-8");
  for (const [relativePath, content] of extras) {
    const target = join(skillsDir, name, relativePath);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content, "utf-8");
  }
}

describe("copySkillTree (full tree copy)", () => {
  test("copies SKILL.md and bundled files, updates frontmatter name, preserves body", () => {
    makeSkillTree(
      "demo-skill",
      "---\nname: demo-skill\ndescription: demo\n---\n\nBody stays intact.\n",
      [
        ["scripts/run.py", "print('hi')"],
        ["assets/data/nested.txt", "nested"],
        [".hidden-junk.tmp", "should not copy"],
      ],
    );
    const result = copySkillTree("demo-skill", "demo-skill-1");
    expect(result).toBe("demo-skill-1");
    expect(readFileSync(join(skillsDir, "demo-skill-1", "SKILL.md"), "utf8"))
      .toBe("---\nname: demo-skill-1\ndescription: demo\n---\n\nBody stays intact.\n");
    expect(readFileSync(join(skillsDir, "demo-skill-1", "scripts", "run.py"), "utf8")).toBe("print('hi')");
    expect(readFileSync(join(skillsDir, "demo-skill-1", "assets", "data", "nested.txt"), "utf8")).toBe("nested");
    expect(existsSync(join(skillsDir, "demo-skill-1", ".hidden-junk.tmp"))).toBe(false);
    // Source directory remains untouched (copy, not move).
    expect(readFileSync(join(skillsDir, "demo-skill", "SKILL.md"), "utf8"))
      .toBe("---\nname: demo-skill\ndescription: demo\n---\n\nBody stays intact.\n");
  });

  test("preserves replacement on name: line when quoted", () => {
    makeSkillTree("quoted", '---\nname: "quoted"\ndescription: d\n---\nbody');
    expect(copySkillTree("quoted", "quoted-1")).toBe("quoted-1");
    const copied = readFileSync(join(skillsDir, "quoted-1", "SKILL.md"), "utf8");
    expect(copied.startsWith("---\nname: quoted-1\n")).toBe(true);
    expect(copied.endsWith("---\nbody")).toBe(true);
  });

  test("rejects existing target, invalid pi name, or missing source", () => {
    makeSkillTree("taken", "---\nname: taken\ndescription: d\n---\nb");
    expect(copySkillTree("taken", "taken")).toBeNull(); // target already exists
    expect(copySkillTree("taken", "Bad_Name")).toBeNull(); // uppercase/underscore
    expect(copySkillTree("taken", "-lead")).toBeNull(); // leading hyphen
    expect(copySkillTree("taken", "a--b")).toBeNull(); // consecutive hyphens
    expect(copySkillTree("no-such-skill", "any-name")).toBeNull(); // missing source
  });

  test("copies full tree unchanged when SKILL.md has no frontmatter", () => {
    makeSkillTree("plain", "no frontmatter here", [["note.txt", "n"]]);
    expect(copySkillTree("plain", "plain-1")).toBe("plain-1");
    expect(readFileSync(join(skillsDir, "plain-1", "SKILL.md"), "utf8")).toBe("no frontmatter here");
    expect(readFileSync(join(skillsDir, "plain-1", "note.txt"), "utf8")).toBe("n");
  });
});
