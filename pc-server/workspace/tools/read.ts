// Adapted from pi (https://github.com/badlogic/pi-mono), MIT © Mario Zechner
// Source: packages/coding-agent/src/core/tools/read.ts (v0.83.0).
// PC adaptations: OpenAI JSON Schema, raw base64 images capped by maxImageBytes (default 10MB),
// and options.modelSupportsImages passed from dispatch context.

import { constants } from "node:fs";
import { access as fsAccess, readFile as fsReadFile } from "node:fs/promises";
import { detectSupportedImageMimeTypeFromFile } from "./mime";
import { resolveReadPathAsync } from "./path-utils";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate";
import type { ToolImageContent, ToolTextContent, WorkspaceToolDefinition } from "./types";

export interface ReadToolInput {
  path: string;
  offset?: number;
  limit?: number;
}

export interface ReadToolDetails {
  truncation?: TruncationResult;
}

/**
 * Pluggable operations for the read tool.
 * Override these to delegate file reading to remote systems (for example SSH).
 * PC: boundary validation layer (M1-3) is injected here.
 */
export interface ReadOperations {
  /** Read file contents as a Buffer */
  readFile: (absolutePath: string) => Promise<Buffer>;
  /** Check if file is readable (throw if not) */
  access: (absolutePath: string) => Promise<void>;
  /** Detect image MIME type, return null or undefined for non-images */
  detectImageMimeType?: (absolutePath: string) => Promise<string | null | undefined>;
}

const defaultReadOperations: ReadOperations = {
  readFile: (path) => fsReadFile(path),
  access: (path) => fsAccess(path, constants.R_OK),
  detectImageMimeType: detectSupportedImageMimeTypeFromFile,
};

const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ReadToolOptions {
  /** Custom operations for file reading. Default: local filesystem */
  operations?: ReadOperations;
  /** Whether the current model supports image input. Default: true */
  modelSupportsImages?: boolean;
  /** Hard image size limit (replaces pi image resizing pipeline). Default: 10MB */
  maxImageBytes?: number;
}

const READ_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: "Path to the file to read (relative or absolute)" },
    offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
    limit: { type: "number", description: "Maximum number of lines to read" },
  },
  required: ["path"],
} as const;

const NON_VISION_IMAGE_NOTE =
  "[Current model does not support images. The image will be omitted from this request.]";

export function createReadTool(
  cwd: string,
  options?: ReadToolOptions,
): WorkspaceToolDefinition<ReadToolInput, ReadToolDetails | undefined> {
  const ops = options?.operations ?? defaultReadOperations;
  const modelSupportsImages = options?.modelSupportsImages ?? true;
  const maxImageBytes = options?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  return {
    name: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). Images are sent as attachments. For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
    parameters: READ_SCHEMA as unknown as Record<string, unknown>,
    async execute({ path, offset, limit }, signal?) {
      if (signal?.aborted) throw new Error("Operation aborted");
      const throwIfAborted = (): void => {
        if (signal?.aborted) throw new Error("Operation aborted");
      };

      const absolutePath = await resolveReadPathAsync(path, cwd);
      throwIfAborted();
      // Check if file exists and is readable.
      await ops.access(absolutePath);
      throwIfAborted();
      const mimeType = ops.detectImageMimeType ? await ops.detectImageMimeType(absolutePath) : undefined;
      throwIfAborted();
      let content: (ToolTextContent | ToolImageContent)[];
      let details: ReadToolDetails | undefined;
      const nonVisionImageNote = modelSupportsImages ? undefined : NON_VISION_IMAGE_NOTE;
      if (mimeType) {
        // Read image as binary.
        const buffer = await ops.readFile(absolutePath);
        throwIfAborted();
        if (buffer.length > maxImageBytes) {
          // PC adaptation: no resize pipeline; error when exceeding maxImageBytes
          let textNote = `Read image file [${mimeType}]\nImage is ${formatSize(buffer.length)}, exceeds ${formatSize(maxImageBytes)} limit and cannot be attached.`;
          if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
          content = [{ type: "text", text: textNote }];
        } else {
          let textNote = `Read image file [${mimeType}]`;
          if (nonVisionImageNote) textNote += `\n${nonVisionImageNote}`;
          content = [
            { type: "text", text: textNote },
            { type: "image", data: buffer.toString("base64"), mimeType },
          ];
        }
      } else {
        // Read text content.
        const buffer = await ops.readFile(absolutePath);
        throwIfAborted();
        const textContent = buffer.toString("utf-8");
        const allLines = textContent.split("\n");
        const totalFileLines = allLines.length;
        // Apply offset if specified. Convert from 1-indexed input to 0-indexed array access.
        const startLine = offset ? Math.max(0, offset - 1) : 0;
        const startLineDisplay = startLine + 1;
        // Check if offset is out of bounds.
        if (startLine >= allLines.length) {
          throw new Error(`Offset ${offset} is beyond end of file (${allLines.length} lines total)`);
        }
        let selectedContent: string;
        let userLimitedLines: number | undefined;
        // If limit is specified by the user, honor it first. Otherwise truncateHead decides.
        if (limit !== undefined) {
          const endLine = Math.min(startLine + limit, allLines.length);
          selectedContent = allLines.slice(startLine, endLine).join("\n");
          userLimitedLines = endLine - startLine;
        } else {
          selectedContent = allLines.slice(startLine).join("\n");
        }
        // Apply truncation, respecting both line and byte limits.
        const truncation = truncateHead(selectedContent);
        let outputText: string;
        if (truncation.firstLineExceedsLimit) {
          // First line alone exceeds the byte limit. Point the model at a bash fallback.
          const firstLineSize = formatSize(Buffer.byteLength(allLines[startLine], "utf-8"));
          outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
          details = { truncation };
        } else if (truncation.truncated) {
          // Truncation occurred. Build an actionable continuation notice.
          const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
          const nextOffset = endLineDisplay + 1;
          outputText = truncation.content;
          if (truncation.truncatedBy === "lines") {
            outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
          } else {
            outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
          }
          details = { truncation };
        } else if (userLimitedLines !== undefined && startLine + userLimitedLines < allLines.length) {
          // User-specified limit stopped early, but the file still has more content.
          const remaining = allLines.length - (startLine + userLimitedLines);
          const nextOffset = startLine + userLimitedLines + 1;
          outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
        } else {
          // No truncation and no remaining user-limited content.
          outputText = truncation.content;
        }
        content = [{ type: "text", text: outputText }];
      }

      throwIfAborted();
      return { content, details };
    },
  };
}
