// tools/skills-validation.test.ts — P4 skill metadata validation (spec §3.1)
//
// Contract parity gate (same family as workspace-tools.test): validateSkillMetadata mirrors pi's
// private validateName/validateDescription rules and diagnostic text. We verify behaviorally by
// feeding the same fixture dir to pi's loadSkillsFromDir and asserting verbatim diagnostic parity.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-skillsval-test-"));

const { skillsDir } = await import("../foundation/paths");
const { listSkills, listSkillsWithDiagnostics, parseSkillFrontmatter, skillMetadataFromFile, validateSkillMetadata } = await import("./skills");
const { loadSkillsFromDir } = await import("../../pi/packages/coding-agent/src/core/skills.ts");

function makeSkill(dirName: string, body: string): void {
  mkdirSync(join(skillsDir, dirName), { recursive: true });
  writeFileSync(join(skillsDir, dirName, "SKILL.md"), body, "utf-8");
}

afterAll(() => {
  // Dedicated mkdtemp data dir; cleaned up by OS temp.
});

describe("validateSkillMetadata rules", () => {
  test("missing description is the only error; valid skill has zero warnings", () => {
    expect(validateSkillMetadata("good-skill", { name: "good-skill", description: "ok" })).toEqual([]);
    const issues = validateSkillMetadata("no-desc", { name: "no-desc" });
    expect(issues).toEqual([{ level: "error", message: "description is required" }]);
  });

  test("name rules are warnings only (pi still loads): uppercase/hyphen-bounds/too-long/dir-mismatch", () => {
    const upper = validateSkillMetadata("Bad_Name", {});
    expect(upper.some((i) => i.message.includes("invalid characters"))).toBe(true);
    expect(upper.every((i) => i.level !== "error" || i.message === "description is required")).toBe(true);

    const hyphen = validateSkillMetadata("x", { name: "-lead", description: "d" });
    expect(hyphen.map((i) => i.message)).toContain("name must not start or end with a hyphen");

    const doubled = validateSkillMetadata("x", { name: "a--b", description: "d" });
    expect(doubled.map((i) => i.message)).toContain("name must not contain consecutive hyphens");

    const long = validateSkillMetadata("x", { name: "a".repeat(70), description: "d" });
    expect(long.map((i) => i.message)).toContain("name exceeds 64 characters (70)");

    const mismatch = validateSkillMetadata("folder-a", { name: "other-name", description: "d" });
    expect(mismatch.some((i) => i.message.includes('does not match its folder "folder-a"'))).toBe(true);
  });
});

describe("pi contract parity (upgrade regression gate)", () => {
  test("mirrored rules match pi loadSkillsFromDir diagnostics verbatim", () => {
    const fixtures = mkdtempSync(join(tmpdir(), "rkh-skillfixture-"));
    const cases: Array<{ dir: string; body: string }> = [
      { dir: "clean-skill", body: "---\nname: clean-skill\ndescription: fine\n---\nbody" },
      { dir: "missing-desc", body: "---\nname: missing-desc\n---\nbody" },
      { dir: "UPPER_case", body: "---\ndescription: fine\n---\nbody" }, // name falls back to folder name (invalid uppercase)
      { dir: "long-name", body: `---\nname: ${"a".repeat(70)}\ndescription: fine\n---\nbody` },
      { dir: "hyphen-edge", body: "---\nname: a--b-\ndescription: fine\n---\nbody" },
      { dir: "long-desc", body: `---\nname: long-desc\ndescription: ${"d".repeat(1100)}\n---\nbody` },
    ];
    for (const item of cases) {
      mkdirSync(join(fixtures, item.dir), { recursive: true });
      writeFileSync(join(fixtures, item.dir, "SKILL.md"), item.body, "utf-8");
    }

    const piMessages = loadSkillsFromDir({ dir: fixtures, source: "path" })
      .diagnostics.map((diagnostic) => diagnostic.message)
      .sort();
    const ourMessages = cases
      .flatMap((item) => {
        const frontmatter = parseSkillFrontmatter(item.body);
        return validateSkillMetadata(item.dir, frontmatter)
          .filter((issue) => !issue.message.includes("does not match its folder")) // Our extra rule not present in pi
          .map((issue) => issue.message);
      })
      .sort();
    expect(ourMessages).toEqual(piMessages);
  });
});

describe("list surface", () => {
  test("name falls back to dir (matches pi); missing description excluded from available list but kept in diagnostics", () => {
    makeSkill("fallback-name", "---\ndescription: no explicit name\n---\nbody");
    makeSkill("broken-skill", "---\nname: broken-skill\n---\nbody");

    const available = listSkills();
    expect(available.map((skill) => skill.name)).toContain("fallback-name");
    expect(available.map((skill) => skill.name)).not.toContain("broken-skill");

    const all = listSkillsWithDiagnostics();
    const broken = all.find((skill) => skill.name === "broken-skill");
    expect(broken?.available).toBe(false);
    expect(broken?.issues.some((issue) => issue.level === "error")).toBe(true);
    const fallback = all.find((skill) => skill.name === "fallback-name");
    expect(fallback?.available).toBe(true);

    expect(skillMetadataFromFile("fallback-name")?.name).toBe("fallback-name");
  });
});
