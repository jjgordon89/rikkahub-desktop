// assets/fonts.ts — Font catalog and file resolution (builtin/custom/system font enumeration, CSS names, file lookup)
// Rule: pure move from server.ts (phase 5.3b), behavior unchanged.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BuiltinManifest, FontEntry, FontWeightFile, ManifestEntry } from "../foundation/types";
import { customFontsDir, executableDir, rootDir } from "../foundation/paths";

const FONT_EXTENSIONS = [".woff2", ".woff", ".ttf", ".otf", ".ttc"] as const;
export const FONT_EXTENSIONS_SET = new Set<string>(FONT_EXTENSIONS);
export const FONT_MIME: Record<string, string> = {
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ttc": "font/collection",
};
const FONT_FORMAT: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
  // .ttc (TrueType Collection) has no dedicated format value; browsers only recognize truetype/opentype, etc.
  // Using "collection" makes browsers skip @font-face; using truetype loads the first face in the collection.
  ".ttc": "truetype",
};
// Single CJK font files can be 10+ MB; 50MB headroom is plenty and larger files are almost certainly accidental.
export const MAX_FONT_BYTES = 50 * 1024 * 1024;
const FONT_DEFAULT_FALLBACK = "system-ui, sans-serif";

// Fallback list when system enumeration fails (e.g. locked-down Windows).
const COMMON_FONTS_FALLBACK: FontEntry[] = [
  "Microsoft YaHei", "DengXian", "Segoe UI", "SimSun", "SimHei", "KaiTi", "FangSong",
  "Consolas", "Times New Roman", "Arial", "Courier New",
].map((name) => ({
  id: `system:${name}`,
  label: name,
  cssName: name,
  family: `"${name}", ${FONT_DEFAULT_FALLBACK}`,
  source: "system" as const,
  weights: [] as FontWeightFile[],
}));

export function fontExtension(name: string): string {
  return name.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
}
export function isFontFile(name: string): boolean {
  return FONT_EXTENSIONS_SET.has(fontExtension(name));
}
// Bare filename: no path separators or NUL bytes. Rejects path traversal (e.g. ../etc/passwd).
export function isBareFileName(name: string): boolean {
  return !!name && !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}
// @font-face family name = filename without extension. Keep full stem (including -Regular etc.) to avoid collisions.
export function fontCssName(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "");
}
function fontFormat(fileName: string): string | undefined {
  return FONT_FORMAT[fontExtension(fileName)];
}
// Display name cleanup: "LXGWWenKai-Regular" -> "LXGWWenKai". Strips common weight suffixes and replaces separators with spaces.
function prettifyFontLabel(fileName: string): string {
  return fontCssName(fileName)
    .replace(/[-_](regular|normal|book|light|medium|semibold|demibold|bold|black|thin|extralight|extrabold)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim() || fontCssName(fileName);
}
// Extract the first family name from a CSS font-family stack (used for @font-face font-family).
// `"A B", serif` -> `A B`; `Cursive, serif` -> `Cursive`.
function firstFamilyName(family: string): string {
  const m = family.trim().match(/^"([^"]+)"|^'([^']+)'|^([^,]+)/);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? family.trim()).trim();
}
function readBuiltinFontManifest(): BuiltinManifest {
  for (const p of [resolve(executableDir, "fonts", "manifest.json"), resolve(rootDir, "fonts", "manifest.json")]) {
    if (existsSync(p)) {
      try { return JSON.parse(readFileSync(p, "utf-8")) as BuiltinManifest; }
      catch { /* ignore corrupt manifest, fall back to auto-derivation */ }
    }
  }
  return {};
}

// Build a weight-family entry from manifest weights, filtering out missing files.
function makeWeightedFamilyEntry(source: "builtin" | "custom", manifestId: string, entry: ManifestEntry, fontDirs: string[]): FontEntry | null {
  const family = entry.family?.trim();
  if (!family || !Array.isArray(entry.weights) || entry.weights.length === 0) return null;
  const cssName = firstFamilyName(family);
  const weights: FontWeightFile[] = [];
  const seenFiles = new Set<string>();
  for (const w of entry.weights) {
    const fileName = w.file;
    if (!isBareFileName(fileName) || !isFontFile(fileName) || seenFiles.has(fileName.toLowerCase())) continue;
    seenFiles.add(fileName.toLowerCase());
    // File must exist in one of the directories, otherwise skip to avoid broken @font-face URLs.
    const exists = fontDirs.some((d) => existsSync(join(d, fileName)));
    if (!exists) continue;
    weights.push({ fileName, weight: w.weight || 400, style: w.style === "italic" ? "italic" : "normal", format: fontFormat(fileName) });
  }
  if (weights.length === 0) return null;
  const label = entry.label?.trim() || cssName;
  return { id: `${source}:${manifestId}`, label, cssName, family, source, weights };
}

export function makeBundledFontEntry(source: "builtin" | "custom", fileName: string, override?: { label?: string; family?: string }): FontEntry {
  const cssName = override?.family?.trim() ? firstFamilyName(override.family) : fontCssName(fileName);
  const label = override?.label?.trim() || prettifyFontLabel(fileName);
  const family = override?.family?.trim() || `"${fontCssName(fileName)}", ${FONT_DEFAULT_FALLBACK}`;
  return {
    id: `${source}:${fileName}`,
    label,
    cssName,
    family,
    source,
    weights: [{ fileName, weight: 400, style: "normal", format: fontFormat(fileName) }],
  };
}

export function listBuiltinFonts(): FontEntry[] {
  const manifest = readBuiltinFontManifest();
  // Index single-file overrides by lowercase filename for case-insensitive lookup.
  const manifestByLowerFile: Record<string, ManifestEntry> = {};
  for (const [k, v] of Object.entries(manifest)) {
    if (!v.weights) manifestByLowerFile[k.toLowerCase()] = v;
  }
  const fontDirs = [resolve(executableDir, "fonts"), resolve(rootDir, "fonts")];
  const out: FontEntry[] = [];
  const consumedFiles = new Set<string>();   // Files already consumed by a manifest family; skip auto-derivation
  const seenAutoFiles = new Set<string>();

  // 1) Process manifest weight-family definitions first (e.g. HarmonyOS Sans).
  for (const [manifestId, entry] of Object.entries(manifest)) {
    if (!entry.weights) continue;
    const built = makeWeightedFamilyEntry("builtin", manifestId, entry, fontDirs);
    if (built) {
      out.push(built);
      for (const w of built.weights) consumedFiles.add(w.fileName.toLowerCase());
    }
  }

  // 2) Scan directories and auto-derive (or apply single-file manifest override) for remaining files.
  for (const dir of fontDirs) {
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { continue; }
    for (const name of entries) {
      if (!isFontFile(name)) continue;
      const key = name.toLowerCase();
      if (seenAutoFiles.has(key) || consumedFiles.has(key)) continue;
      seenAutoFiles.add(key);
      out.push(makeBundledFontEntry("builtin", name, manifestByLowerFile[key]));
    }
  }
  return out;
}

export function listCustomFonts(): FontEntry[] {
  try {
    mkdirSync(customFontsDir, { recursive: true });
    return readdirSync(customFontsDir)
      .filter(isFontFile)
      .map((name) => makeBundledFontEntry("custom", name));
  } catch {
    return [];
  }
}

// Cached system font enumeration (once per platform). Deduplication against builtins happens in
// listFontCatalog since builtins can change with the manifest.
let cachedRawSystemFamilies: string[] | null = null;
function readSystemFontFamilies(): string[] {
  if (cachedRawSystemFamilies) return cachedRawSystemFamilies;
  const families = new Set<string>();
  try {
    if (process.platform === "linux") {
      // fc-list family field: one or more comma-separated family names per line.
      const proc = Bun.spawnSync(["fc-list", ":", "family"], { stdout: "pipe", stderr: "pipe", timeout: 5_000 });
      const out = proc.stdout instanceof Buffer ? proc.stdout.toString("utf8") : String(proc.stdout ?? "");
      for (const line of out.split(/\r?\n/)) {
        for (const f of line.split(",")) {
          const name = f.trim();
          if (name && !name.includes(":")) families.add(name);
        }
      }
    } else if (process.platform === "win32") {
      // powershell.exe = Windows PowerShell 5.1, built into Windows with System.Drawing out of the box.
      // InstalledFontCollection returns clean family names without parsing binary font name tables.
      const script = "Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }";
      const proc = Bun.spawnSync(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { stdout: "pipe", stderr: "pipe", timeout: 15_000 });
      const out = proc.stdout instanceof Buffer ? proc.stdout.toString("utf8") : String(proc.stdout ?? "");
      for (const line of out.split(/\r?\n/)) {
        const name = line.trim();
        if (name) families.add(name);
      }
    }
  } catch {
    /* enumeration failed -> families empty -> use fallback list */
  }
  cachedRawSystemFamilies = families.size > 0 ? [...families].sort((a, b) => a.localeCompare(b)) : null;
  // Return [] (not null) on failure: signature is string[], so null would crash callers;
  // cache stays null so failures are not cached and retry next time (bug caught by strictNullChecks).
  return cachedRawSystemFamilies ?? [];
}

// System FontEntry list: exclude names matching builtin/custom (prefer bundled fonts, no duplicates).
export function listSystemFonts(excludeNames: Set<string>): FontEntry[] {
  const raw = readSystemFontFamilies();
  if (!raw) return COMMON_FONTS_FALLBACK.filter((entry) => !excludeNames.has(entry.cssName.toLowerCase()));
  return raw
    .filter((name) => !excludeNames.has(name.toLowerCase()))
    .map((name) => ({
      id: `system:${name}`,
      label: name,
      cssName: name,
      family: `"${name}", ${FONT_DEFAULT_FALLBACK}`,
      source: "system" as const,
      weights: [] as FontWeightFile[],
    }));
}

// Serve font file: lookup builtin in executableDir/fonts or rootDir/fonts; custom in pc-data/fonts.
export function resolveFontFile(source: "builtin" | "custom", fileName: string): string | null {
  if (!isBareFileName(fileName) || !isFontFile(fileName)) return null;
  if (source === "custom") {
    const p = join(customFontsDir, fileName);
    return existsSync(p) ? p : null;
  }
  for (const dir of [resolve(executableDir, "fonts"), resolve(rootDir, "fonts")]) {
    const p = join(dir, fileName);
    if (existsSync(p)) return p;
  }
  return null;
}
