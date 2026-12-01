// Adapted from pi (https://github.com/badlogic/pi-mono), MIT © Mario Zechner
// Source: packages/coding-agent/src/core/tools/grep.ts (v0.83.0). schema/description,
// output format (path:line: text, context path-line- text), limits, and hints preserved verbatim.
// PC adaptation: pi shells out to ripgrep (ensureTool downloads it); fallback (no bash)
// avoids external binaries, using fs-walk + JS RegExp line-by-line matching.
// Engine differences: JS RegExp (not Rust regex); files over maxFileBytes
// (default 512KB, matching read limit) and binary files (NUL in first 8KB) are silently skipped.
// Mount policy (2026-08-01): mounted only when bash is unavailable.

import { readFile as fsReadFile, stat as fsStat } from "node:fs/promises";
import { basename } from "node:path";
import { Glob } from "bun";
import { resolveToCwd } from "./path-utils";
import { walkDirectory } from "./fs-walk";
import {
  DEFAULT_MAX_BYTES,
  formatSize,
  GREP_MAX_LINE_LENGTH,
  type TruncationResult,
  truncateHead,
  truncateLine,
} from "./truncate";
import type { WorkspaceToolDefinition } from "./types";

export interface GrepToolInput {
  pattern: string;
  path?: string;
  glob?: string;
  ignoreCase?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
}

const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024; // matches boundary.READ_HARD_LIMIT_BYTES
const BINARY_SNIFF_BYTES = 8192;

export interface GrepToolDetails {
  truncation?: TruncationResult;
  matchLimitReached?: number;
  linesTruncated?: boolean;
  visitCapReached?: boolean;
}

/**
 * Pluggable operations for the grep tool.
 * PC: boundary validation layer is injected here.
 */
export interface GrepOperations {
  /** Check if path is a directory. Throws if path does not exist. */
  isDirectory: (absolutePath: string) => Promise<boolean> | boolean;
  /** Read file contents (binary; engine decodes) */
  readFile: (absolutePath: string) => Promise<Buffer> | Buffer;
  /** File size in bytes (oversized files are skipped, not read) */
  statSize: (absolutePath: string) => Promise<number> | number;
}

const defaultGrepOperations: GrepOperations = {
  isDirectory: async (p) => (await fsStat(p)).isDirectory(),
  readFile: (p) => fsReadFile(p),
  statSize: async (p) => (await fsStat(p)).size,
};

export interface GrepToolOptions {
  /** Custom operations for grep. Default: local filesystem */
  operations?: GrepOperations;
  /** Per-file size limit (larger files silently skipped). Default: 512KB */
  maxFileBytes?: number;
}

const GREP_SCHEMA = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "Search pattern (regex or literal string)" },
    path: { type: "string", description: "Directory or file to search (default: current directory)" },
    glob: { type: "string", description: "Filter files by glob pattern, e.g. '*.ts' or '**/*.spec.ts'" },
    ignoreCase: { type: "boolean", description: "Case-insensitive search (default: false)" },
    literal: { type: "boolean", description: "Treat pattern as literal string instead of regex (default: false)" },
    context: { type: "number", description: "Number of lines to show before and after each match (default: 0)" },
    limit: { type: "number", description: "Maximum number of matches to return (default: 100)" },
  },
  required: ["pattern"],
} as const;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Approximate rg --glob semantics: patterns without / match basename at any depth; with / match relative path.
// Full-path patterns keep both raw and wildcard-prefixed globs (implementations differ on
// whether `**` matches zero directory levels; either match succeeds).
function compileGlobFilter(glob: string): { globs: Glob[]; fullPath: boolean } {
  if (glob.includes("/")) {
    const effective = glob.startsWith("/") ? glob.slice(1) : glob;
    const variants = [effective];
    if (!effective.startsWith("**/") && effective !== "**") variants.push(`**/${effective}`);
    return { globs: variants.map((v) => new Glob(v)), fullPath: true };
  }
  return { globs: [new Glob(glob)], fullPath: false };
}

function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < end; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

interface GrepMatch {
  relativePath: string;
  lineNumber: number;
  /** All lines of the file (for context rendering; shared reference within a file) */
  lines: string[];
}

export function createGrepTool(
  cwd: string,
  options?: GrepToolOptions,
): WorkspaceToolDefinition<GrepToolInput, GrepToolDetails | undefined> {
  const ops = options?.operations ?? defaultGrepOperations;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  return {
    name: "grep",
    description: `Search file contents for a pattern. Returns matching lines with file paths and line numbers. Respects .gitignore. Output is truncated to ${DEFAULT_LIMIT} matches or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Long lines are truncated to ${GREP_MAX_LINE_LENGTH} chars.`,
    parameters: GREP_SCHEMA as unknown as Record<string, unknown>,
    async execute({ pattern, path: searchDir, glob, ignoreCase, literal, context, limit }, signal?) {
      const throwIfAborted = (): void => {
        if (signal?.aborted) throw new Error("Operation aborted");
      };
      throwIfAborted();

      const searchPath = resolveToCwd(searchDir || ".", cwd);
      let isDirectory: boolean;
      try {
        isDirectory = await ops.isDirectory(searchPath);
      } catch (e: any) {
        // Only map filesystem ENOENT to Path not found; rethrow boundary errors and others as-is
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new Error(`Path not found: ${searchPath}`);
        throw e;
      }

      let regex: RegExp;
      try {
        regex = new RegExp(literal ? escapeRegExp(pattern) : pattern, ignoreCase ? "i" : "");
      } catch (e: any) {
        throw new Error(`Invalid regex pattern: ${e.message}`);
      }
      const globFilter = glob ? compileGlobFilter(glob) : null;
      const contextValue = context && context > 0 ? Math.floor(context) : 0;
      const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);

      let matchCount = 0;
      let matchLimitReached = false;
      let linesTruncated = false;
      const matches: GrepMatch[] = [];

      const searchFile = async (absolutePath: string, relativePath: string): Promise<boolean> => {
        throwIfAborted();
        try {
          const size = await ops.statSize(absolutePath);
          if (size > maxFileBytes) return true;
          const buffer = await ops.readFile(absolutePath);
          if (looksBinary(buffer)) return true;
          const lines = buffer.toString("utf-8").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
          for (let i = 0; i < lines.length; i++) {
            if (!regex.test(lines[i])) continue;
            matchCount++;
            matches.push({ relativePath, lineNumber: i + 1, lines });
            if (matchCount >= effectiveLimit) {
              matchLimitReached = true;
              return false;
            }
          }
        } catch {
          // Skip unreadable files so a single failure does not abort global search
        }
        return true;
      };

      let visitCapReached = false;
      if (!isDirectory) {
        await searchFile(searchPath, basename(searchPath));
      } else {
        // Sync walker + async file read: collect candidate files first (walker has maxVisited cap), then search
        const candidates: Array<{ absolutePath: string; relativePath: string }> = [];
        const walk = walkDirectory(searchPath, {
          signal,
          onEntry({ absolutePath, relativePath }) {
            if (globFilter) {
              const target = globFilter.fullPath ? relativePath : (relativePath.split("/").pop() ?? relativePath);
              if (!globFilter.globs.some((g) => g.match(target))) return;
            }
            candidates.push({ absolutePath, relativePath });
          },
        });
        visitCapReached = walk.visitCapReached;
        for (const candidate of candidates) {
          if (!(await searchFile(candidate.absolutePath, candidate.relativePath))) break;
        }
      }
      throwIfAborted();

      if (matchCount === 0) {
        return { content: [{ type: "text", text: "No matches found" }], details: undefined };
      }

      // Output format matches pi verbatim: match path:line: text; context path-line- text
      const outputLines: string[] = [];
      for (const match of matches) {
        const start = contextValue > 0 ? Math.max(1, match.lineNumber - contextValue) : match.lineNumber;
        const end = contextValue > 0 ? Math.min(match.lines.length, match.lineNumber + contextValue) : match.lineNumber;
        for (let current = start; current <= end; current++) {
          const lineText = match.lines[current - 1] ?? "";
          const { text: truncatedText, wasTruncated } = truncateLine(lineText);
          if (wasTruncated) linesTruncated = true;
          if (current === match.lineNumber) outputLines.push(`${match.relativePath}:${current}: ${truncatedText}`);
          else outputLines.push(`${match.relativePath}-${current}- ${truncatedText}`);
        }
      }

      const rawOutput = outputLines.join("\n");
      // Apply byte truncation. There is no line limit here because the match limit already capped rows.
      const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
      let output = truncation.content;
      const details: GrepToolDetails = {};
      const notices: string[] = [];
      if (matchLimitReached) {
        notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
        details.matchLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (linesTruncated) {
        notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
        details.linesTruncated = true;
      }
      if (visitCapReached && !matchLimitReached) {
        notices.push("Directory tree too large, search stopped early. Narrow the path argument");
        details.visitCapReached = true;
      }
      if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
      return {
        content: [{ type: "text", text: output }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };
}
