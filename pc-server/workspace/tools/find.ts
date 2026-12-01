// Adapted from pi (https://github.com/badlogic/pi-mono), MIT © Mario Zechner
// Ported from packages/coding-agent/src/core/tools/find.ts (v0.83.0) using fs-walk + Bun.Glob
// instead of external fd binary. Mounted only when bash is unavailable.

import { pathExists, resolveToCwd } from "./path-utils";
import { walkDirectory } from "./fs-walk";
import { Glob } from "bun";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateHead } from "./truncate";
import type { WorkspaceToolDefinition } from "./types";

export interface FindToolInput {
  pattern: string;
  path?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 1000;

export interface FindToolDetails {
  truncation?: TruncationResult;
  resultLimitReached?: number;
  visitCapReached?: boolean;
}

/**
 * Pluggable operations for the find tool.
 * PC: boundary validation layer is injected here.
 */
export interface FindOperations {
  /** Check if path exists */
  exists: (absolutePath: string) => Promise<boolean> | boolean;
}

const defaultFindOperations: FindOperations = {
  exists: pathExists,
};

export interface FindToolOptions {
  /** Custom operations for find. Default: local filesystem */
  operations?: FindOperations;
}

const FIND_SCHEMA = {
  type: "object",
  properties: {
    pattern: {
      type: "string",
      description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'",
    },
    path: { type: "string", description: "Directory to search in (default: current directory)" },
    limit: { type: "number", description: "Maximum number of results (default: 1000)" },
  },
  required: ["pattern"],
} as const;

// pi/fd semantics: patterns with '/' match full path (auto-prefixed with **/); otherwise match basename at any depth.
function compileFindPattern(pattern: string): { globs: Glob[]; fullPath: boolean } {
  if (pattern.includes("/")) {
    const effective = pattern.startsWith("/") ? pattern.slice(1) : pattern;
    const variants = [effective];
    if (!effective.startsWith("**/") && effective !== "**") {
      variants.push(`**/${effective}`);
    }
    return { globs: variants.map((v) => new Glob(v)), fullPath: true };
  }
  return { globs: [new Glob(pattern)], fullPath: false };
}

export function createFindTool(
  cwd: string,
  options?: FindToolOptions,
): WorkspaceToolDefinition<FindToolInput, FindToolDetails | undefined> {
  const ops = options?.operations ?? defaultFindOperations;
  return {
    name: "find",
    description: `Search for files by glob pattern. Returns matching file paths relative to the search directory. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} results or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first).`,
    parameters: FIND_SCHEMA as unknown as Record<string, unknown>,
    async execute({ pattern, path: searchDir, limit }, signal?) {
      if (signal?.aborted) throw new Error("Operation aborted");

      const searchPath = resolveToCwd(searchDir || ".", cwd);
      if (!(await ops.exists(searchPath))) {
        throw new Error(`Path not found: ${searchPath}`);
      }

      const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);
      let compiled: { globs: Glob[]; fullPath: boolean };
      try {
        compiled = compileFindPattern(pattern);
      } catch {
        throw new Error(`Invalid glob pattern: ${pattern}`);
      }

      const matches: string[] = [];
      const walk = walkDirectory(searchPath, {
        signal,
        includeDirectories: true,
        onEntry({ relativePath, isDirectory }) {
          const target = compiled.fullPath ? relativePath : (relativePath.split("/").pop() ?? relativePath);
          if (!compiled.globs.some((g) => g.match(target))) return;
          matches.push(isDirectory ? `${relativePath}/` : relativePath);
          if (matches.length >= effectiveLimit) return false;
        },
      });

      if (matches.length === 0) {
        return { content: [{ type: "text", text: "No files found matching pattern" }], details: undefined };
      }

      const resultLimitReached = matches.length >= effectiveLimit;
      const rawOutput = matches.join("\n");
      const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
      let resultOutput = truncation.content;
      const details: FindToolDetails = {};
      const notices: string[] = [];
      if (resultLimitReached) {
        notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
        details.resultLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (walk.visitCapReached && !resultLimitReached) {
        notices.push("Directory tree too large, search stopped early. Narrow the path argument");
        details.visitCapReached = true;
      }
      if (notices.length > 0) {
        resultOutput += `\n\n[${notices.join(". ")}]`;
      }
      return {
        content: [{ type: "text", text: resultOutput }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };
}
