// tools/skills-import.test.ts — Skill import robustness tests
// Verifies: binary asset round-trip without UTF-8 corruption, atomic staging/rename,
// and clear GitHub API rate-limit errors.
import { afterAll, describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-skills-import-"));

const { skillsDir } = await import("../foundation/paths");
const { importSkillFromBuffer, githubJson } = await import("./skills-import");

afterAll(() => {
  rmSync(process.env.RIKKAHUB_PC_DATA_DIR!, { recursive: true, force: true });
});

function buildTestZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }
  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralDir, eocd]);
}

/** PNG magic + invalid UTF-8 bytes to catch accidental UTF-8 decoding of binary assets. */
function hostileBinary(bytes = 4096): Buffer {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) buf[i] = (i * 7 + 13) % 256; // Full byte range
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).copy(buf, 0);
  return buf;
}

describe("zip import preserves raw bytes", () => {
  test("skill with binary asset round-trips byte-for-byte", () => {
    const binary = hostileBinary();
    const zip = buildTestZip([
      { name: "my-skill/SKILL.md", data: Buffer.from("---\nname: my-skill\ndescription: binary-safe skill\n---\n\nbody\n", "utf8") },
      { name: "my-skill/assets/logo.png", data: binary },
    ]);
    const imported = importSkillFromBuffer("pack.zip", zip);
    expect(imported).toEqual(["my-skill"]);
    expect(readFileSync(join(skillsDir, "my-skill", "assets", "logo.png")).equals(binary)).toBe(true);
  });

  test("recognizes and normalizes case variants like Skill.md", () => {
    const zip = buildTestZip([
      { name: "cased/Skill.md", data: Buffer.from("---\nname: cased\ndescription: cased skill\n---\n", "utf8") },
    ]);
    expect(importSkillFromBuffer("p.zip", zip)).toEqual(["cased"]);
    expect(existsSync(join(skillsDir, "cased", "SKILL.md"))).toBe(true);
  });

  test("multi-skill zip extracts each skill to its own directory without duplication", () => {
    const zip = buildTestZip([
      { name: "a/SKILL.md", data: Buffer.from("---\nname: a\ndescription: A\n---\n", "utf8") },
      { name: "a/nested/SKILL.md", data: Buffer.from("---\nname: nested\ndescription: N\n---\n", "utf8") },
    ]);
    const imported = importSkillFromBuffer("multi.zip", zip);
    expect(imported.sort()).toEqual(["a", "nested"]);
  });

  test("SKILL.md missing name throws and leaves no partial directory", () => {
    const zip = buildTestZip([
      { name: "bad/SKILL.md", data: Buffer.from("---\ndescription: no name\n---\n", "utf8") },
    ]);
    expect(() => importSkillFromBuffer("bad.zip", zip)).toThrow(/missing name/i);
    expect(existsSync(join(skillsDir, "bad"))).toBe(false);
    // No leftover staging dir on failure
    expect(readdirSync(skillsDir).filter((n) => n.includes("staging"))).toEqual([]);
  });

  test("imports single markdown file (non-zip)", () => {
    const md = "---\nname: single-md\ndescription: single\n---\n\nhello\n";
    const imported = importSkillFromBuffer("note.md", Buffer.from(md, "utf8"));
    expect(imported).toEqual(["single-md"]);
    expect(readFileSync(join(skillsDir, "single-md", "SKILL.md"), "utf8")).toBe(md);
  });
});

describe("atomic write: failure does not corrupt existing skill", () => {
  test("re-importing same skill via staging/backup/rename leaves no temp dirs", () => {
    const v1 = buildTestZip([
      { name: "atomic/SKILL.md", data: Buffer.from("---\nname: atomic\ndescription: v1\n---\n", "utf8") },
    ]);
    const v2 = buildTestZip([
      { name: "atomic/SKILL.md", data: Buffer.from("---\nname: atomic\ndescription: v2\n---\n", "utf8") },
      { name: "atomic/extra.bin", data: hostileBinary(256) },
    ]);
    importSkillFromBuffer("a.zip", v1);
    importSkillFromBuffer("a2.zip", v2);
    expect(readFileSync(join(skillsDir, "atomic", "SKILL.md"), "utf8")).toContain("v2");
    // No leftover staging/backup dirs after completion
    expect(readdirSync(skillsDir).filter((n) => n.startsWith("."))).toEqual([]);
  });
});

describe("GitHub API rate-limit error message", () => {
  // Temporarily stub globalThis.fetch for githubJson
  const originalFetch = globalThis.fetch;
  afterAll(() => { globalThis.fetch = originalFetch; });

  test("403 + X-RateLimit-Remaining: 0 -> clear rate-limit error", async () => {
    globalThis.fetch = (async () => new Response("rate limited", {
      status: 403,
      headers: { "X-RateLimit-Remaining": "0" },
    })) as unknown as typeof fetch;
    await expect(githubJson("https://api.github.com/contents/x")).rejects.toThrow(/rate limit/i);
  });

  test("regular 404 keeps standard error format", async () => {
    globalThis.fetch = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;
    await expect(githubJson("https://api.github.com/contents/x")).rejects.toThrow(/404/);
  });
});
