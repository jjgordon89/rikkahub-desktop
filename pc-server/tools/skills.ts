// tools/skills.ts — Skill directory read/write helpers
// Rule: depends only on foundation paths and fs; does not read/write state.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isRecord } from "../foundation/utils";
import { skillsDir } from "../foundation/paths";
import type { SkillMetadata } from "../foundation/types";

export function safeSkillDir(skillName: string) {
  const name = skillName.trim();
  if (!name || name === "." || name === ".." || /[\\/]/.test(name)) return null;
  const root = resolve(skillsDir);
  const target = resolve(root, name);
  if (dirname(target) !== root) return null;
  return target;
}

export function safeSkillFile(skillName: string, relativePath: string) {
  if (!relativePath.trim()) return null;
  const dir = safeSkillDir(skillName);
  if (!dir) return null;
  const root = resolve(dir);
  const target = resolve(root, relativePath);
  if (target !== root && !target.startsWith(`${root}\\`) && !target.startsWith(`${root}/`)) return null;
  return target;
}

export function parseSkillFrontmatter(content: string) {
  const result: Record<string, string> = {};
  if (!content.startsWith("---")) return result;
  const match = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!match || match.index === undefined) return result;
  const yaml = content.slice(3, 3 + match.index).trim();
  for (const line of yaml.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim().replace(/^"|"$/g, "");
    if (key && value) result[key] = value;
  }
  return result;
}

function extractSkillBody(content: string) {
  if (!content.startsWith("---")) return content;
  const match = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
  if (!match || match.index === undefined) return content;
  return content.slice(3 + match.index + match[0].length).replace(/^[\r\n]+/, "");
}

export function skillMetadataFromFile(skillName: string): SkillMetadata | null {
  const file = safeSkillFile(skillName, "SKILL.md");
  if (!file || !existsSync(file)) return null;
  const content = readFileSync(file, "utf8");
  const frontmatter = parseSkillFrontmatter(content);
  // P4 alignment with pi (skills.ts loadSkillFromFile): name falls back to directory name so
  // skills loadable by pi remain visible for enabledSkills; missing description is a hard
  // reject matching pi (see listSkillsWithDiagnostics for diagnostics).
  const name = frontmatter.name?.trim() || skillName;
  const description = frontmatter.description?.trim();
  if (!description) return null;
  return {
    name,
    description,
    compatibility: frontmatter.compatibility,
    allowedTools: frontmatter["allowed-tools"]?.split(/\s+/).filter(Boolean) ?? [],
  };
}

// ---- Validation (P4, plan §3.1: skill editor hints + settings inline diagnostics) ----

export interface SkillValidationIssue {
  /** error = pi refuses to load (skill inactive); warning = pi loads with warning. */
  level: "error" | "warning";
  message: string;
}

const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

/** Validation rules and messages mirror pi verbatim (coding-agent/src/core/skills.ts validateName/
 *  validateDescription; locked by contract tests against pi loadSkillsFromDir diagnostics).
 *  The final "directory name mismatch" check is our own addition (chat engine use_skill looks up
 *  by directory name, so a mismatch makes it unfindable). */
export function validateSkillMetadata(
  dirName: string,
  frontmatter: Record<string, string>,
): SkillValidationIssue[] {
  const issues: SkillValidationIssue[] = [];
  const description = frontmatter.description?.trim();
  if (!description) {
    issues.push({ level: "error", message: "description is required" });
  } else if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    issues.push({
      level: "warning",
      message: `description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${description.length})`,
    });
  }
  const name = frontmatter.name?.trim() || dirName;
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    issues.push({ level: "warning", message: `name exceeds ${MAX_SKILL_NAME_LENGTH} characters (${name.length})` });
  }
  if (!/^[a-z0-9-]+$/.test(name)) {
    issues.push({ level: "warning", message: "name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)" });
  }
  if (name.startsWith("-") || name.endsWith("-")) {
    issues.push({ level: "warning", message: "name must not start or end with a hyphen" });
  }
  if (name.includes("--")) {
    issues.push({ level: "warning", message: "name must not contain consecutive hyphens" });
  }
  if (frontmatter.name?.trim() && frontmatter.name.trim() !== dirName) {
    issues.push({
      level: "warning",
      message: `name "${frontmatter.name.trim()}" does not match its folder "${dirName}" (skill lookup uses the folder name in chat sessions)`,
    });
  }
  return issues;
}

export interface SkillWithDiagnostics extends SkillMetadata {
  /** false = pi refuses to load (missing description); visible in list but inactive. */
  available: boolean;
  issues: SkillValidationIssue[];
}

/** Settings page only: includes "unusable skills" (missing description, excluded by listSkills) and diagnostics.
 *  Chat/pi engine mounting continues to use listSkills (usable skills only). */
export function listSkillsWithDiagnostics(): SkillWithDiagnostics[] {
  mkdirSync(skillsDir, { recursive: true });
  const result: SkillWithDiagnostics[] = [];
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = safeSkillFile(entry.name, "SKILL.md");
    if (!file || !existsSync(file)) continue;
    const frontmatter = parseSkillFrontmatter(readFileSync(file, "utf8"));
    const issues = validateSkillMetadata(entry.name, frontmatter);
    const metadata = skillMetadataFromFile(entry.name);
    result.push(
      metadata
        ? { ...metadata, available: true, issues }
        : {
          name: frontmatter.name?.trim() || entry.name,
          description: frontmatter.description?.trim() ?? "",
          compatibility: frontmatter.compatibility,
          allowedTools: frontmatter["allowed-tools"]?.split(/\s+/).filter(Boolean) ?? [],
          available: false,
          issues,
        },
    );
  }
  return result;
}

export function listSkills(): SkillMetadata[] {
  mkdirSync(skillsDir, { recursive: true });
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => skillMetadataFromFile(entry.name))
    .filter(Boolean) as SkillMetadata[];
}

export function readSkillBody(skillName: string) {
  const file = safeSkillFile(skillName, "SKILL.md");
  if (!file || !existsSync(file)) return null;
  return extractSkillBody(readFileSync(file, "utf8"));
}

export function readSkillContent(skillName: string) {
  const file = safeSkillFile(skillName, "SKILL.md");
  if (!file || !existsSync(file)) return null;
  return readFileSync(file, "utf8");
}

export function listSkillFiles(skillName: string) {
  const dir = safeSkillDir(skillName);
  if (!dir || !existsSync(dir)) return [];
  const root = resolve(dir);
  const result: Array<{ path: string; size: number; type: "file" | "directory" }> = [];
  const visit = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const full = join(current, entry.name);
      const relativePath = resolve(full).slice(root.length + 1).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        result.push({ path: relativePath, size: 0, type: "directory" });
        visit(full);
      } else {
        result.push({ path: relativePath, size: statSync(full).size, type: "file" });
      }
    }
  };
  visit(root);
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

export function exportSkills() {
  return listSkills().map((skill) => ({ ...skill, content: readSkillContent(skill.name) ?? "" }));
}

export function importSkills(skills: unknown) {
  if (!Array.isArray(skills)) return;
  for (const item of skills) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = String(record.name ?? "").trim();
    const dir = safeSkillDir(name);
    if (!dir) continue;
    mkdirSync(dir, { recursive: true });
    const files = Array.isArray(record.files) ? record.files : [];
    if (files.length > 0) {
      for (const file of files) {
        if (!isRecord(file)) continue;
        const relativePath = String(file.path ?? "").replace(/\\/g, "/");
        if (!relativePath || relativePath.includes("..") || relativePath.startsWith("/")) continue;
        const target = resolve(dir, relativePath);
        // Batch 2 R1-3 pattern: prefix check must include separator. Line 128 blocks ".." and leading "/",
        // but Windows drive-letter paths (e.g. "C:/.../<dir>X/...") could resolve to a sibling dir
        // with the same prefix if using bare startsWith.
        const base = resolve(dir);
        if (!target.startsWith(`${base}\\`) && !target.startsWith(`${base}/`)) continue;
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, String(file.content ?? ""));
      }
      continue;
    }
    const content = String(record.content ?? "");
    if (content) writeFileSync(join(dir, "SKILL.md"), content);
  }
}

export function defaultSkillContent(name = "new-skill") {
  return `---\nname: ${name}\ndescription: Describe when this skill should be used\n---\n\nWrite the skill instructions here.\n`;
}

/**
 * Duplicate a skill as a full directory tree (bundled scripts/assets may be required by the skill).
 * Updates SKILL.md frontmatter name to match the new directory name (otherwise chat engine lookup
 * by directory name fails; see validateSkillMetadata). Returns new name, or null if source is
 * missing, target exists, or new name is invalid.
 */
export function copySkillTree(sourceName: string, targetName: string): string | null {
  const source = safeSkillDir(sourceName);
  const target = safeSkillDir(targetName);
  if (!source || !target || !existsSync(source) || existsSync(target)) return null;
  // New name must satisfy pi naming rules (lowercase/digits/hyphens, no leading/trailing/consecutive hyphens)
  // so duplicating does not produce a skill with warnings.
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(targetName) || targetName.length > 64) return null;
  cpSync(source, target, { recursive: true, filter: (src) => !basename(src).startsWith(".") });
  const skillMd = join(target, "SKILL.md");
  const content = existsSync(skillMd) ? readFileSync(skillMd, "utf8") : null;
  if (content != null && content.startsWith("---")) {
    const match = content.slice(3).match(/\r?\n---(?:\r?\n|$)/);
    if (match && match.index !== undefined) {
      const head = content.slice(0, 3 + match.index).replace(/^(\s*name:\s*).*$/m, `$1${targetName}`);
      writeFileSync(skillMd, head + content.slice(3 + match.index));
    }
  }
  return targetName;
}
