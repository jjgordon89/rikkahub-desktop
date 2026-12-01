// agents/global-agents.ts — Global workspace instructions (pc-data/AGENTS.md, engine-agnostic)
//
// User-authored personal instruction layer applied to all workspace sessions (aligned with Android ~/.agents).
// Lives at pc-data/AGENTS.md alongside skills/ and memory/ as an app-level resource:
// pi engine injects it via agentsFilesOverride (resources.ts, read-only), and future engines import this module.
// Candidate name order matches pi's loadContextFileFromDir (first hit wins; editor reads/writes the active file,
// or creates the standard name when none exists).

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { globalAgentsPath } from "../foundation/paths";
import { reportError } from "../observability/app-errors";

/** Candidate filenames (same order as pi resource-loader.loadContextFileFromDir, excluding
 *  AGENTS.override.md which is pi's manual override mechanism, not the user editor target). */
export const GLOBAL_AGENTS_CANDIDATES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

const GLOBAL_AGENTS_MAX_BYTES = 512 * 1024;

export const GLOBAL_AGENTS_TEMPLATE = `# AGENTS.md

Personal instructions for the AI agent, applied to every workspace session.

## Communication

- (Language, tone, formatting preferences...)

## Preferences

- (How you like the agent to approach tasks, ask questions, use tools...)

## Workflow

- (Recurring habits: run tests first, prefer specific tools, summarize before editing...)
`;

export interface GlobalAgentsFile {
  /** Existing candidate filename, or "AGENTS.md" to be created if none exists. */
  fileName: string;
  exists: boolean;
  content: string;
  /** Default template pre-filled when creating a new file in the UI. */
  template: string;
}

/** Directory-parameterized (matching json-store *In convention): isolated dir in tests, dataDir in production. */
function findGlobalContextFileIn(baseDir: string): string | null {
  for (const name of GLOBAL_AGENTS_CANDIDATES) {
    try {
      if (statSync(join(baseDir, name)).isFile()) return name;
    } catch {
      // Missing/unreadable: try next candidate
    }
  }
  return null;
}

export function readGlobalAgentsFileIn(baseDir: string): GlobalAgentsFile {
  const found = findGlobalContextFileIn(baseDir);
  if (!found) return { fileName: "AGENTS.md", exists: false, content: "", template: GLOBAL_AGENTS_TEMPLATE };
  try {
    return {
      fileName: found,
      exists: true,
      content: readFileSync(join(baseDir, found), "utf8"),
      template: GLOBAL_AGENTS_TEMPLATE,
    };
  } catch (err) {
    // Candidate exists but cannot be read (e.g. Windows AV EBUSY/EPERM right after save).
    // Called on every workspace turn assembly; throwing would surface an error banner every turn.
    // Degrade as missing for this turn (self-heals once unlocked), matching Android's silent skip,
    // while recording an entry in the error center per P2-1.
    reportError(
      "workspace",
      "warn",
      "Failed to read global workspace instructions; skipping injection for this turn (will retry next turn)",
      err,
      "global_agents_read_failed",
      { path: join(baseDir, found) },
    );
    return { fileName: found, exists: false, content: "", template: GLOBAL_AGENTS_TEMPLATE };
  }
}

export function writeGlobalAgentsFileIn(baseDir: string, content: string): GlobalAgentsFile {
  if (Buffer.byteLength(content, "utf-8") > GLOBAL_AGENTS_MAX_BYTES) {
    throw new Error("AGENTS.md is too large (limit 512KB)");
  }
  // Write to the active candidate (edit existing CLAUDE.md in place rather than creating a shadowed duplicate).
  const fileName = findGlobalContextFileIn(baseDir) ?? "AGENTS.md";
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, fileName), content, "utf-8");
  return { fileName, exists: true, content, template: GLOBAL_AGENTS_TEMPLATE };
}

/** Production read directly from pc-data/. */
export function readGlobalAgentsFile(): GlobalAgentsFile {
  return readGlobalAgentsFileIn(dirname(globalAgentsPath));
}

export function writeGlobalAgentsFile(content: string): GlobalAgentsFile {
  return writeGlobalAgentsFileIn(dirname(globalAgentsPath), content);
}
