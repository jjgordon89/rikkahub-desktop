// tools/skills-import.ts — Skill import (GitHub repo fetch / zip or single-file import, atomic write + path safety check)
// Rule: moved verbatim from server.ts (Phase 5.3c); behavior unchanged.

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fetchWithTimeout } from "../foundation/net";
import { dirname, join, resolve } from "node:path";
import type { GitHubSkillFile, GitHubSkillInfo } from "../foundation/types";
import { skillsDir } from "../foundation/paths";
import { readZipEntries } from "../files";
import { parseSkillFrontmatter, safeSkillDir, skillMetadataFromFile } from "./skills";

function parseGitHubSkillUrl(repoUrl: string): GitHubSkillInfo | null {
  const trimmed = repoUrl.trim().replace(/\/+$/, "");
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\/tree\/([^/]+)(?:\/(.*))?)?$/.exec(trimmed);
  if (!match) return null;
  return {
    owner: match[1],
    repo: match[2].replace(/\.git$/i, ""),
    branch: match[3] || "HEAD",
    path: match[4] || "",
  };
}

/** GitHub Contents API request with human-readable rate-limit/HTTP errors. Exported for regression tests. */
export async function githubJson(url: string) {
  const response = await fetchWithTimeout(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "RikkaHub-PC" } });
  // Unauthenticated GitHub API is limited to 60 req/hr; give a clear hint instead of generic read failure
  // (aligned with Android 9f02586d).
  if ((response.status === 403 || response.status === 429) && response.headers.get("X-RateLimit-Remaining") === "0") {
    throw new Error("GitHub API rate limit exceeded, please try again later");
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`GitHub ${response.status}: ${text.slice(0, 500) || response.statusText}`);
  return JSON.parse(text);
}

async function collectGitHubSkillFiles(info: GitHubSkillInfo, dirPath: string, basePath: string, result: GitHubSkillFile[]) {
  const apiPath = dirPath ? encodeURI(dirPath).replace(/#/g, "%23") : "";
  const apiUrl = `https://api.github.com/repos/${info.owner}/${info.repo}/contents/${apiPath}?ref=${encodeURIComponent(info.branch)}`;
  const payload = await githubJson(apiUrl);
  const items = Array.isArray(payload) ? payload : [payload];
  for (const item of items) {
    const type = String(item.type ?? "");
    const itemPath = String(item.path ?? "");
    const relativePath = itemPath.replace(new RegExp(`^${basePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/?`), "");
    if (type === "file") {
      const downloadUrl = String(item.download_url ?? "");
      if (!downloadUrl) throw new Error(`GitHub file is missing download_url: ${itemPath}`);
      result.push({ relativePath: relativePath || itemPath.split("/").pop() || itemPath, downloadUrl });
    } else if (type === "dir") {
      await collectGitHubSkillFiles(info, itemPath, basePath, result);
    }
  }
}

export async function importSkillFromGitHub(repoUrl: string) {
  const info = parseGitHubSkillUrl(repoUrl);
  if (!info) throw new Error("Invalid GitHub repository URL. Supports https://github.com/owner/repo or /tree/branch/sub/path");
  const files: GitHubSkillFile[] = [];
  await collectGitHubSkillFiles(info, info.path, info.path, files);
  const skillFile = files.find((file) => file.relativePath === "SKILL.md");
  if (!skillFile) throw new Error("SKILL.md not found in directory");
  const downloaded = new Map<string, Buffer>();
  for (const file of files) {
    const response = await fetchWithTimeout(file.downloadUrl, { headers: { "User-Agent": "RikkaHub-PC" }, timeoutMs: 60_000 });
    if (!response.ok) throw new Error(`Failed to download file ${file.relativePath}: ${response.status}`);
    downloaded.set(file.relativePath, Buffer.from(await response.arrayBuffer()));
  }
  const skillContent = downloaded.get("SKILL.md")?.toString("utf8") ?? "";
  const frontmatter = parseSkillFrontmatter(skillContent);
  const name = frontmatter.name?.trim();
  if (!name) throw new Error("Invalid SKILL.md format: missing name field");
  saveSkillFileBytesAtomically(name, downloaded);
  const metadata = skillMetadataFromFile(name);
  if (!metadata) throw new Error("Skill frontmatter must include name and description");
  return { ...metadata, content: skillContent };
}

// Aligned with Android SkillManager.saveSkillFileBytesAtomically (commit af9b1f35):
// 1) Write full dir into .{name}.staging.<rand>.tmp; 2) rename old dir to
// .{name}.backup.<rand>.tmp; 3) rename staging to target dir; 4) delete backup.
// Roll back to original state on any failure.
function saveSkillFileBytesAtomically(skillName: string, files: Map<string, Buffer>) {
  const targetDir = safeSkillDir(skillName);
  if (!targetDir) throw new Error("Invalid skill name");
  mkdirSync(skillsDir, { recursive: true });
  const stagingDir = join(skillsDir, `.${skillName}.staging.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  const backupDir = join(skillsDir, `.${skillName}.backup.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    mkdirSync(stagingDir, { recursive: true });
    const root = resolve(stagingDir);
    for (const [relativePath, content] of files) {
      const target = resolve(root, relativePath);
      if (target !== root && !target.startsWith(root + "\\") && !target.startsWith(root + "/")) {
        throw new Error(`Invalid file path: ${relativePath}`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    if (!existsSync(join(stagingDir, "SKILL.md"))) {
      throw new Error("Missing SKILL.md file");
    }
    if (existsSync(targetDir)) renameSync(targetDir, backupDir);
    renameSync(stagingDir, targetDir);
    if (existsSync(backupDir)) rmSync(backupDir, { recursive: true, force: true });
  } catch (err) {
    if (existsSync(stagingDir)) rmSync(stagingDir, { recursive: true, force: true });
    if (!existsSync(targetDir) && existsSync(backupDir)) renameSync(backupDir, targetDir);
    throw err;
  }
}

// Normalize ZIP entry path: strip backslashes, leading slashes, and `.` segments; reject `..`.
function normalizeZipEntryPath(path: string): string | null {
  const parts = path.replace(/\\/g, "/").replace(/^\/+/, "").split("/")
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

function isPathInsideBase(path: string, basePath: string): boolean {
  return basePath.length === 0 || path === basePath || path.startsWith(`${basePath}/`);
}

function relativeToSkillBase(path: string, basePath: string): string | null {
  if (basePath.length === 0) return path;
  if (path === basePath) return null;
  const stripped = path.startsWith(`${basePath}/`) ? path.slice(basePath.length + 1) : path;
  return stripped === path ? null : stripped;
}

function isZipBuffer(fileName: string, buf: Buffer): boolean {
  if (fileName.toLowerCase().endsWith(".zip")) return true;
  if (buf.length < 4) return false;
  const sig = buf.readUInt32LE(0);
  // PK\x03\x04 | PK\x05\x06 | PK\x07\x08
  return sig === 0x04034b50 || sig === 0x06054b50 || sig === 0x08074b50;
}

// Mirrors Android SkillsVM.importSkillMarkdown / importSkillsFromZip:
//  - single markdown: parse frontmatter, write atomically;
//  - zip: scan all SKILL.md files, write each root skill dir atomically, skip nested skills.
// Returns array of imported skill names; throws on failure.
export function importSkillFromBuffer(fileName: string, buf: Buffer): string[] {
  if (isZipBuffer(fileName, buf)) {
    return importSkillsFromZipBuffer(buf);
  }
  const content = buf.toString("utf8");
  const frontmatter = parseSkillFrontmatter(content);
  const name = frontmatter.name?.trim();
  if (!name) throw new Error("Invalid SKILL.md format: missing name field");
  if (!frontmatter.description?.trim()) throw new Error("Invalid SKILL.md format: missing description field");
  saveSkillFileBytesAtomically(name, new Map([["SKILL.md", Buffer.from(content, "utf8")]]));
  return [name];
}

function importSkillsFromZipBuffer(buf: Buffer): string[] {
  // Use readZipEntries (supports store/deflate, matching Android ZipInputStream).
  // Aggregate entries by normalized path into a Map.
  const rawEntries = readZipEntries(buf);
  if (rawEntries.length === 0) throw new Error("Archive is empty or unreadable");
  const files = new Map<string, Buffer>();
  for (const entry of rawEntries) {
    const path = normalizeZipEntryPath(entry.name);
    if (!path) continue;
    files.set(path, entry.data);
  }

  const skillMdPaths = Array.from(files.keys())
    .filter((path) => path.split("/").pop()?.toLowerCase() === "skill.md")
    .sort();
  if (skillMdPaths.length === 0) throw new Error("SKILL.md not found in archive");

  const skillBasePaths = skillMdPaths.map((path) => {
    const slash = path.lastIndexOf("/");
    return slash < 0 ? "" : path.slice(0, slash);
  });

  const importedNames: string[] = [];
  for (let i = 0; i < skillMdPaths.length; i += 1) {
    const skillMdPath = skillMdPaths[i];
    const basePath = skillBasePaths[i];
    const skillBuf = files.get(skillMdPath);
    if (!skillBuf) throw new Error(`Failed to read: ${skillMdPath}`);
    const skillContent = skillBuf.toString("utf8");
    const frontmatter = parseSkillFrontmatter(skillContent);
    const name = frontmatter.name?.trim();
    if (!name) throw new Error(`Invalid ${skillMdPath} format: missing name field`);
    if (!frontmatter.description?.trim()) throw new Error(`Invalid ${skillMdPath} format: missing description field`);

    const skillFiles = new Map<string, Buffer>();
    for (const [path, content] of files) {
      // Skip files inside nested skills
      const insideNested = skillBasePaths.some((otherBase, otherIndex) => {
        if (otherIndex === i) return false;
        return isPathInsideBase(path, otherBase) && (basePath.length === 0 || isPathInsideBase(otherBase, basePath));
      });
      if (insideNested) continue;
      const relative = relativeToSkillBase(path, basePath);
      if (relative == null) continue;
      const targetPath = relative.toLowerCase() === "skill.md" ? "SKILL.md" : relative;
      skillFiles.set(targetPath, content);
    }

    if (!skillFiles.has("SKILL.md")) {
      // Normalize entry filename casing (zip may contain Skill.md, etc.)
      skillFiles.set("SKILL.md", Buffer.from(skillContent, "utf8"));
    }
    saveSkillFileBytesAtomically(name, skillFiles);
    if (!importedNames.includes(name)) importedNames.push(name);
  }
  return importedNames;
}
