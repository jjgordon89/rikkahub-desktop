// workspace/tools/fs-walk.ts — Shared directory walker for fallback grep/find tools (PC-built)
// pi's grep/find shells out to ripgrep/fd by default (ensureTool downloads them); PC's fallback
// targets Windows machines without even bash, so avoid external binaries and use pure TS walk + Bun.Glob.
// Semantics:
// - Always skip .git and node_modules (matching pi find custom ops ignore list), cannot be
//   re-included via .gitignore (security boundary, same as pi);
// - Also skip well-known build artifact dirs (SKIPPED_ARTIFACT_DIRS, below): pi relies on fd/.gitignore
//   so it does not hardcode them, whereas this fallback runs without fd and would otherwise walk tens of thousands of
//   artifacts (e.g. src-tauri/target has 14,591 entries). Evaluated alongside .gitignore so !dir/ can re-include;
//   clearing this array reverts to pure pi semantics with no walker changes;
// - Supports common .gitignore subset: blanks/comments, negation !, trailing /, anchored / patterns, */**/? globs;
//   layered per directory with git "later rule wins" semantics;
// - Never follows symlinks (boundary safety: prevents escaping workspace via symlinks);
// - maxVisited cap prevents runaway traversal on huge trees and flags truncation when hit.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";

const ALWAYS_SKIPPED_DIRS = new Set([".git", "node_modules"]);

/**
 * Well-known build artifact/cache directory names skipped during walk (can be re-included via .gitignore !name/).
 * Only includes names almost never used for source dirs; projects that do can explicitly re-include with !name/.
 * Leave empty to revert to native pi semantics (only .git/node_modules + .gitignore).
 */
const SKIPPED_ARTIFACT_DIRS: readonly string[] = [
  "target", // Rust / Maven
  "build",
  "dist",
  "out",
  "coverage", // Test coverage reports
  "__pycache__", // Python bytecode cache
  ".next", // Next.js
  ".nuxt", // Nuxt
  ".svelte-kit", // SvelteKit
  ".turbo", // Turborepo cache
  ".cache",
  ".parcel-cache",
  ".react-router", // React Router 7 build artifacts
];
const SKIPPED_ARTIFACT_SET: ReadonlySet<string> = new Set(SKIPPED_ARTIFACT_DIRS);

const DEFAULT_MAX_VISITED = 100_000;

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  /** true = match basename at any depth (pattern has no /); false = match path relative to .gitignore dir */
  basenameOnly: boolean;
  glob: Glob;
}

/** Compile .gitignore text into rules; prefix is the posix path of the .gitignore dir relative to walk root. */
function compileGitignore(content: string, prefix: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    if (!line) continue;
    const anchored = line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    try {
      if (anchored) {
        const pattern = prefix ? `${prefix}/${line}` : line;
        rules.push({ negated, dirOnly, basenameOnly: false, glob: new Glob(pattern) });
      } else {
        rules.push({ negated, dirOnly, basenameOnly: true, glob: new Glob(line) });
      }
    } catch {
      // Silently skip invalid patterns per git behavior
    }
  }
  return rules;
}

/** Later rule wins: evaluate all rules and take the negation bit of the last match. */
function isIgnored(rules: IgnoreRule[], relativePath: string, baseName: string, isDirectory: boolean): boolean {
  // Artifact dir skip acts as rule #0, overridable by .gitignore !name/ (later rule wins).
  // When SKIPPED_ARTIFACT_DIRS is empty this is always false, reverting to pure .gitignore semantics.
  let ignored = isDirectory && SKIPPED_ARTIFACT_SET.has(baseName);
  for (const rule of rules) {
    if (rule.dirOnly && !isDirectory) continue;
    const hit = rule.basenameOnly ? rule.glob.match(baseName) : rule.glob.match(relativePath);
    if (hit) ignored = !rule.negated;
  }
  return ignored;
}

export interface WalkEntry {
  absolutePath: string;
  /** Posix path relative to walk root */
  relativePath: string;
  isDirectory: boolean;
}

export interface WalkOptions {
  signal?: AbortSignal;
  /** Visited entry cap, default 100_000 */
  maxVisited?: number;
  /** Whether to invoke callback for directory entries (needed by find, not grep) */
  includeDirectories?: boolean;
  /** Return false to stop traversal early (e.g. hit result limit) */
  onEntry: (entry: WalkEntry) => boolean | void;
}

export interface WalkResult {
  stoppedEarly: boolean;
  visitCapReached: boolean;
}

/** Synchronous DFS walk (local disk, sync is sufficient; gated by cap and callback). Lexicographic order for stable output. */
export function walkDirectory(root: string, options: WalkOptions): WalkResult {
  const maxVisited = options.maxVisited ?? DEFAULT_MAX_VISITED;
  let visited = 0;
  let stoppedEarly = false;
  let visitCapReached = false;

  const visit = (dir: string, prefix: string, inheritedRules: IgnoreRule[]): boolean => {
    if (options.signal?.aborted) throw new Error("Operation aborted");

    let rules = inheritedRules;
    try {
      const gitignore = readFileSync(join(dir, ".gitignore"), "utf-8");
      rules = [...inheritedRules, ...compileGitignore(gitignore, prefix)];
    } catch {
      // Missing .gitignore is normal
    }

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return true; // Skip unreadable directories so a single error does not abort the whole walk
    }
    entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

    for (const entry of entries) {
      if (options.signal?.aborted) throw new Error("Operation aborted");
      if (entry.isSymbolicLink()) continue;
      const isDirectory = entry.isDirectory();
      if (!isDirectory && !entry.isFile()) continue;
      if (isDirectory && ALWAYS_SKIPPED_DIRS.has(entry.name)) continue;

      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnored(rules, relativePath, entry.name, isDirectory)) continue;

      if (++visited > maxVisited) {
        visitCapReached = true;
        return false;
      }

      if (!isDirectory || options.includeDirectories) {
        const keepGoing = options.onEntry({ absolutePath: join(dir, entry.name), relativePath, isDirectory });
        if (keepGoing === false) {
          stoppedEarly = true;
          return false;
        }
      }
      if (isDirectory && !visit(join(dir, entry.name), relativePath, rules)) return false;
    }
    return true;
  };

  visit(root, "", []);
  return { stoppedEarly, visitCapReached };
}
