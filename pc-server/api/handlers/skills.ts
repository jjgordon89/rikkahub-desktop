// api/handlers/skills.ts — Skill routes (list, detail, files, import).
// Discipline: extracted verbatim from server.ts routeApi().

import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { state } from "../../persistence/json-store";
import { defaultSkillContent, copySkillTree, listSkillFiles, listSkillsWithDiagnostics, parseSkillFrontmatter, readSkillContent, safeSkillDir, skillMetadataFromFile } from "../../tools/skills";
import { error, json, readJson } from "../request";
import { updateSettings } from "../../app-config";
import { importSkillFromBuffer, importSkillFromGitHub } from "../../tools/skills-import";

export async function handleSkillRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  // P4: list includes diagnostics (pi refuses available=false skills; frontend shows inline warnings;
  // additive fields only for backwards compatibility).
  if (path === "skills" && request.method === "GET") return json(listSkillsWithDiagnostics());
  const skillFiles = path.match(/^skills\/([^/]+)\/files$/);
  if (skillFiles && request.method === "GET") {
    const name = decodeURIComponent(skillFiles[1]);
    const metadata = skillMetadataFromFile(name);
    if (!metadata) return error("Skill not found", 404);
    return json({ files: listSkillFiles(name) });
  }
  const skillDetail = path.match(/^skills\/([^/]+)$/);
  if (skillDetail && request.method === "GET") {
    const name = decodeURIComponent(skillDetail[1]);
    const metadata = skillMetadataFromFile(name);
    const content = readSkillContent(name);
    if (!metadata || content == null) return error("Skill not found", 404);
    return json({ ...metadata, content });
  }
  if (path === "skills/detail" && request.method === "POST") {
    const body = await readJson<{ name?: string; content?: string }>(request);
    const requestedName = String(body.name ?? parseSkillFrontmatter(body.content ?? "").name ?? "new-skill").trim();
    const dir = safeSkillDir(requestedName);
    if (!dir) return error("Invalid skill name", 400);
    mkdirSync(dir, { recursive: true });
    const content = String(body.content ?? defaultSkillContent(requestedName));
    // Atomic write (matches mobile 9f02586d): write temp file in same dir then rename — if a write
    // fails mid-way, the original file stays intact without a half-written SKILL.md.
    const target = join(dir, "SKILL.md");
    const temp = join(dir, ".SKILL.md.tmp");
    writeFileSync(temp, content);
    renameSync(temp, target);
    const metadata = skillMetadataFromFile(requestedName);
    if (!metadata) return error("Skill frontmatter must include name and description", 400);
    return json({ status: "ok", skill: { ...metadata, content } });
  }
  // Duplicate the entire skill directory tree (SKILL.md + bundled scripts/assets), updating frontmatter name.
  // The frontend computes the numbered suffix name; the server only validates it.
  if (path === "skills/copy" && request.method === "POST") {
    const body = await readJson<{ name?: string; targetName?: string }>(request);
    const name = String(body.name ?? "").trim();
    const targetName = String(body.targetName ?? "").trim();
    if (!name || !targetName) return error("name and targetName are required", 400);
    const copied = copySkillTree(name, targetName);
    if (!copied) return error("Skill not found, target exists, or invalid target name", 400);
    const metadata = skillMetadataFromFile(copied);
    return json({ status: "ok", skill: { ...metadata, name: copied, content: readSkillContent(copied) } });
  }
  if (path === "skills/import-github" && request.method === "POST") {
    const body = await readJson<{ repoUrl?: string }>(request);
    try {
      const skill = await importSkillFromGitHub(String(body.repoUrl ?? ""));
      return json({ status: "ok", skill });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }
  if (path === "skills/import-file" && request.method === "POST") {
    // Matches Android commit af9b1f35: import a single Markdown file or ZIP skill bundle.
    // Frontend POSTs multipart/form-data; extract bytes and delegate to importSkillFromBuffer.
    try {
      const form = await request.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return error("Missing file", 400);
      const buf = Buffer.from(await file.arrayBuffer());
      const imported = importSkillFromBuffer(file.name || "", buf);
      const skills = imported.map((name) => {
        const metadata = skillMetadataFromFile(name);
        const content = readSkillContent(name) ?? "";
        return metadata ? { ...metadata, content } : { name, description: "", content };
      });
      return json({ status: "ok", imported, skills });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 400);
    }
  }
  if (skillDetail && request.method === "DELETE") {
    const name = decodeURIComponent(skillDetail[1]);
    const dir = safeSkillDir(name);
    if (!dir || !existsSync(dir)) return error("Skill not found", 404);
    rmSync(dir, { recursive: true, force: true });
    updateSettings({
      ...state.settings,
      assistants: state.settings.assistants.map((assistant) => ({
        ...assistant,
        enabledSkills: assistant.enabledSkills.filter((skillName) => skillName !== name),
      })),
    });
    return json({ status: "deleted" });
  }
  return null;
}
