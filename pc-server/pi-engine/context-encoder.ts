// pi-engine/context-encoder.ts — DB conversation history -> pi engine context seeding (P7)
//
// SQLite is the single source of truth for both modes. Each turn deterministically rebuilds
// the enriched UI history into pi SessionManager.inMemory() entries so UI edits/regens/forks
// directly rewrite engine memory.
//
// Enrichment & fidelity seam (P8/P9): if template rendering alters text length, fidelity len
// mismatch cleanly degrades the row to legacy (strips thinking). Synthetic rows (reminders/injections)
// encode via normal USER/ASSISTANT paths but are excluded from entryIdsByMessageId and degradedMessageIds.
//
// Determinism = cache stability: encoding the same history twice is byte-identical.
// Uses only row-level data (no clocks/randomness) and shares piPromptInputFromParts.
//
// Fidelity annotations (annotations["pi-fidelity"]) capture message grouping, thinking signatures,
// and api/provider/model metadata. On mismatch or missing annotation, rows degrade to legacy
// (strip thinking + heuristic tool-run grouping).
//
// Reverse tool-result mapping (inverse of event-bridge.ts mapPiToolResult):
// - {error} payload -> isError:true + single text;
// - app channel (metadata.pi.src === "app") -> recompute openAiToolOutput(entries);
// - verbatim channel (workspace tools) -> text as-is / data: image decoded to ImageContent;
// - empty/interrupted tool card -> synthesize isError placeholder so toolCall/toolResult stay paired.

import type { SessionManager } from "../../pi/packages/coding-agent/src/core/session-manager.ts";
import type {
  AssistantMessage,
  ImageContent,
  Message as PiAgentMessage,
  TextContent,
  ToolResultMessage,
  Usage,
  UserMessage,
} from "../../pi/packages/ai/src/types.ts";
import type { JsonValue, Message, MessagePart, Model, ToolOutputEntry } from "../foundation/types";
import { isRecord } from "../foundation/utils";
import { UNRESOLVED_TOOL_RESULT_TEXT, openAiToolOutput } from "../tools/format";
import { parseDataUrl } from "../inference-engine/message-builder";
import { piPromptInputFromParts } from "./attachments";

// ----- Fidelity annotation parsing -----

interface FidelityBlock {
  type: string;
  len?: number;
  sig?: string;
  redacted?: boolean;
  toolCallId?: string;
}

interface FidelityAnnotation {
  api: string;
  provider: string;
  model: string;
  messages: FidelityBlock[][];
}

function fidelityOf(message: Message): FidelityAnnotation | null {
  for (const annotation of message.annotations) {
    if (!isRecord(annotation) || annotation.type !== "pi-fidelity" || !Array.isArray(annotation.messages)) continue;
    const messages: FidelityBlock[][] = [];
    for (const blocks of annotation.messages) {
      if (!Array.isArray(blocks)) return null;
      const parsed: FidelityBlock[] = [];
      for (const block of blocks) {
        if (!isRecord(block) || typeof block.type !== "string") return null;
        parsed.push({
          type: block.type,
          len: typeof block.len === "number" ? block.len : undefined,
          sig: typeof block.sig === "string" ? block.sig : undefined,
          redacted: block.redacted === true,
          toolCallId: typeof block.toolCallId === "string" ? block.toolCallId : undefined,
        });
      }
      messages.push(parsed);
    }
    return {
      api: String(annotation.api ?? ""),
      provider: String(annotation.provider ?? ""),
      model: String(annotation.model ?? ""),
      messages,
    };
  }
  return null;
}

// ----- Tool card -> toolCall / toolResult -----

type ToolPartView = Extract<MessagePart, { type: "tool" }>;

function parseToolArguments(input: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(input || "{}");
    return isRecord(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function errorTextOf(output: ToolOutputEntry[]): string | null {
  for (const entry of output) {
    if (!isRecord(entry)) continue;
    const error = (entry as Record<string, unknown>).error;
    if (typeof error === "string") return error;
  }
  return null;
}

function isAppChannel(output: ToolOutputEntry[]): boolean {
  const first = output[0];
  return (
    isRecord(first) &&
    isRecord(first.metadata) &&
    isRecord(first.metadata.pi) &&
    (first.metadata.pi as Record<string, JsonValue>).src === "app"
  );
}

/** Verbatim channel (inverse of mapPiToolContent): text as-is, data: image decoded to bytes. */
function verbatimContent(output: ToolOutputEntry[]): (TextContent | ImageContent)[] {
  const content: (TextContent | ImageContent)[] = [];
  for (const entry of output) {
    if (!isRecord(entry)) continue;
    if (entry.type === "text") {
      const text = String(entry.text ?? "");
      if (!text && entry.metadata) continue; // Empty text carrier entry (metadata anchor)
      content.push({ type: "text", text });
      continue;
    }
    if (entry.type === "image") {
      const url = String(entry.url ?? "");
      const parsed = parseDataUrl(url);
      // Verbatim images are always data: URIs; fallback to placeholder if malformed.
      if (parsed) content.push({ type: "image", data: parsed.data, mimeType: parsed.mime });
      else if (url) content.push({ type: "text", text: `[Image: ${url}]` });
    }
  }
  return content;
}

function toolResultOf(part: ToolPartView, timestamp: number): ToolResultMessage {
  const output = Array.isArray(part.output) ? part.output : [];
  const errorText = errorTextOf(output);
  if (errorText !== null) {
    return {
      role: "toolResult",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      content: [{ type: "text", text: errorText }],
      isError: true,
      timestamp,
    };
  }
  if (!output.length) {
    // Interrupted call with no result: synthesize deterministic placeholder matching chat engine.
    return {
      role: "toolResult",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      content: [{ type: "text", text: UNRESOLVED_TOOL_RESULT_TEXT }],
      isError: true,
      timestamp,
    };
  }
  const content = isAppChannel(output)
    ? [{ type: "text", text: openAiToolOutput(output) } satisfies TextContent]
    : verbatimContent(output);
  return {
    role: "toolResult",
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    content,
    isError: false,
    timestamp,
  };
}

// ----- Assistant row -> engine message sequence -----

function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function timestampOf(message: Message): number {
  const parsed = Date.parse(message.createdAt);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Fidelity decode: slice merged parts by block lengths. Returns null on any mismatch to fall back to legacy. */
function decodeWithFidelity(message: Message, fidelity: FidelityAnnotation): PiAgentMessage[] | null {
  const parts = message.parts.filter(
    (part): part is MessagePart => isRecord(part) && (part.type === "reasoning" || part.type === "text" || part.type === "tool"),
  );
  let partIndex = 0;
  let charOffset = 0;

  const takeText = (kind: "reasoning" | "text", len: number): string | null => {
    if (len === 0) return ""; // redacted/empty block consumes no part
    while (partIndex < parts.length) {
      const part = parts[partIndex]!;
      if (part.type !== kind) return null;
      const full = kind === "reasoning" ? String((part as { reasoning: string }).reasoning ?? "") : String((part as { text: string }).text ?? "");
      if (charOffset >= full.length && full.length > 0 && charOffset > 0) {
        partIndex += 1;
        charOffset = 0;
        continue;
      }
      if (charOffset + len > full.length) return null;
      const slice = full.slice(charOffset, charOffset + len);
      charOffset += len;
      if (charOffset >= full.length) {
        partIndex += 1;
        charOffset = 0;
      }
      return slice;
    }
    return null;
  };

  const takeTool = (toolCallId: string | undefined): ToolPartView | null => {
    if (partIndex >= parts.length || charOffset !== 0) return null;
    const part = parts[partIndex]!;
    if (part.type !== "tool" || !toolCallId || part.toolCallId !== toolCallId) return null;
    partIndex += 1;
    return part;
  };

  const timestamp = timestampOf(message);
  const out: PiAgentMessage[] = [];
  for (const blocks of fidelity.messages) {
    const content: AssistantMessage["content"] = [];
    const toolParts: ToolPartView[] = [];
    for (const block of blocks) {
      if (block.type === "thinking") {
        const thinking = takeText("reasoning", block.len ?? 0);
        if (thinking === null) return null;
        content.push({
          type: "thinking",
          thinking,
          ...(block.sig ? { thinkingSignature: block.sig } : {}),
          ...(block.redacted ? { redacted: true } : {}),
        });
      } else if (block.type === "text") {
        const text = takeText("text", block.len ?? 0);
        if (text === null) return null;
        content.push({ type: "text", text });
      } else if (block.type === "toolCall") {
        const toolPart = takeTool(block.toolCallId);
        if (!toolPart) return null;
        content.push({
          type: "toolCall",
          id: toolPart.toolCallId,
          name: toolPart.toolName,
          arguments: parseToolArguments(toolPart.input),
        });
        toolParts.push(toolPart);
      } else {
        return null; // Unknown block type: degrade safely rather than guessing
      }
    }
    out.push({
      role: "assistant",
      content,
      api: fidelity.api as AssistantMessage["api"],
      provider: fidelity.provider,
      model: fidelity.model,
      usage: zeroUsage(),
      stopReason: toolParts.length ? "toolUse" : "stop",
      timestamp,
    });
    for (const toolPart of toolParts) out.push(toolResultOf(toolPart, timestamp));
  }
  // Unconsumed non-empty content indicates edits -> degrade whole row
  while (partIndex < parts.length) {
    const part = parts[partIndex]!;
    if (part.type === "tool") return null;
    const full = part.type === "reasoning" ? String((part as { reasoning: string }).reasoning ?? "") : String((part as { text: string }).text ?? "");
    if (charOffset < full.length) return null;
    partIndex += 1;
    charOffset = 0;
  }
  return out;
}

/** Legacy path (no annotation or mismatch): strip thinking and heuristically split after tool runs. */
function decodeLegacy(message: Message, fallbackModel: Model): PiAgentMessage[] {
  const timestamp = timestampOf(message);
  const groups: Array<{ texts: string[]; toolParts: ToolPartView[] }> = [];
  let current = { texts: [] as string[], toolParts: [] as ToolPartView[] };
  let sawTool = false;
  for (const part of message.parts) {
    if (!isRecord(part)) continue;
    if (part.type === "tool") {
      current.toolParts.push(part as ToolPartView);
      sawTool = true;
      continue;
    }
    if (part.type !== "text") continue; // Strip reasoning; skip non-engine parts like loading/image
    const text = String((part as { text: string }).text ?? "");
    if (sawTool) {
      groups.push(current);
      current = { texts: [], toolParts: [] };
      sawTool = false;
    }
    if (text) current.texts.push(text);
  }
  if (current.texts.length || current.toolParts.length) groups.push(current);

  const out: PiAgentMessage[] = [];
  for (const group of groups) {
    const content: AssistantMessage["content"] = [];
    for (const text of group.texts) content.push({ type: "text", text });
    for (const toolPart of group.toolParts) {
      content.push({
        type: "toolCall",
        id: toolPart.toolCallId,
        name: toolPart.toolName,
        arguments: parseToolArguments(toolPart.input),
      });
    }
    if (!content.length) continue;
    out.push({
      role: "assistant",
      content,
      api: "openai-completions" as AssistantMessage["api"],
      provider: "unknown",
      model: message.modelId ?? fallbackModel.modelId,
      usage: zeroUsage(),
      stopReason: group.toolParts.length ? "toolUse" : "stop",
      timestamp,
    });
    for (const toolPart of group.toolParts) out.push(toolResultOf(toolPart, timestamp));
  }
  return out;
}

// ----- User row -----

function encodeUser(message: Message, model: Model): UserMessage | null {
  const input = piPromptInputFromParts(message.parts, model);
  if (!input.text && !input.images.length) return null; // Same empty-input guard as generation entry
  const content: (TextContent | ImageContent)[] = [{ type: "text", text: input.text }];
  content.push(...input.images);
  // Matches agent-session.ts prompt assembly (text block first, images after)
  return { role: "user", content, timestamp: timestampOf(message) };
}

// ----- Row encodability predicate (shared by window anchor and compaction replay) -----

/** Whether this row encodes to >=1 entry; used by effectiveEngineCompaction to ignore cuts on empty rows. */
function encodesToEntries(message: Message, model: Model): boolean {
  if (message.role === "USER") {
    const input = piPromptInputFromParts(message.parts, model);
    return Boolean(input.text) || input.images.length > 0;
  }
  if (message.role === "ASSISTANT") {
    return message.parts.some((part) =>
      isRecord(part) && (part.type === "text" || part.type === "tool"),
    );
  }
  return false; // SYSTEM rows do not enter engine context
}

// ----- Main entry point -----

/** Engine-agnostic DB compaction record (element of conversation.engineCompactions). */
export interface EngineCompactionRecord {
  /** Cut point: messages from this ID onward are kept verbatim; earlier history is replaced by summary. */
  cutMessageId: string;
  summary: string;
  tokensBefore: number;
  createdAt?: string;
}

export interface PiHistoryEncodeResult {
  /** Map of DB messageId -> seeded pi entry IDs (for compaction cut mapping; excludes synthetic rows). */
  entryIdsByMessageId: Map<string, string[]>;
  /** Assistant rows that degraded to legacy (diagnostics/tests; excludes synthetic rows). */
  degradedMessageIds: string[];
}

/** Seed enriched history (excluding current user turn) into an empty in-memory SessionManager.
 *  Applies the latest compaction whose cut point is present. Synthetic rows encode normally without registration. */
export function seedPiSessionFromHistory(options: {
  manager: SessionManager;
  history: Message[];
  model: Model;
  /** EnrichResult.syntheticIds: excludes synthetic rows from cut-point map and degraded diagnostics. */
  syntheticIds?: Set<string>;
  compactions?: EngineCompactionRecord[];
}): PiHistoryEncodeResult {
  const { manager, history, model } = options;
  const syntheticIds = options.syntheticIds ?? new Set<string>();
  const entryIdsByMessageId = new Map<string, string[]>();
  const degradedMessageIds: string[] = [];
  let firstSeededEntryId: string | null = null;

  for (const message of history) {
    const synthetic = syntheticIds.has(message.id);
    const entryIds: string[] = [];
    if (message.role === "USER") {
      const encoded = encodeUser(message, model);
      if (encoded) entryIds.push(manager.appendMessage(encoded));
    } else if (message.role === "ASSISTANT") {
      const fidelity = fidelityOf(message);
      let decoded = fidelity ? decodeWithFidelity(message, fidelity) : null;
      if (!decoded) {
        decoded = decodeLegacy(message, model);
        // Exclude synthetic rows from degradedMessageIds (legacy is their expected path).
        if (decoded.length && !synthetic) degradedMessageIds.push(message.id);
      }
      for (const piMessage of decoded) entryIds.push(manager.appendMessage(piMessage));
    }
    // SYSTEM rows are handled by resources.ts (system prompt / appendSystemPrompt).
    // Synthetic rows are excluded from entryIdsByMessageId (non-DB ids).
    if (entryIds.length) {
      if (firstSeededEntryId === null) firstSeededEntryId = entryIds[0];
      if (!synthetic) entryIdsByMessageId.set(message.id, entryIds);
    }
  }

  // Compaction: use latest valid record. In production (window-anchored), entries before the cut row
  // are only top_of_chat/time injections that must stay visible, so firstKept is the first entry;
  // in unanchored direct calls (unit tests), firstKept is the cut row's first entry.
  const applicable = (options.compactions ?? [])
    .filter((record) => entryIdsByMessageId.has(record.cutMessageId))
    .at(-1);
  if (applicable) {
    const cutEntryIds = entryIdsByMessageId.get(applicable.cutMessageId)!;
    const summaryBoundary = syntheticIds.size
      ? firstSeededEntryId
      : cutEntryIds[0];
    manager.appendCompaction(applicable.summary, summaryBoundary ?? cutEntryIds[0]!, applicable.tokensBefore);
  }

  return { entryIdsByMessageId, degradedMessageIds };
}

/** Find the latest effective compaction record whose cut point is present and encodable, or null. */
export function effectiveEngineCompaction(
  compactions: EngineCompactionRecord[],
  history: Message[],
  model: Model,
): EngineCompactionRecord | null {
  return (
    compactions
      .filter((record) => {
        const cut = history.find((msg) => msg.id === record.cutMessageId);
        return cut !== undefined && encodesToEntries(cut, model);
      })
      .at(-1) ?? null
  );
}
