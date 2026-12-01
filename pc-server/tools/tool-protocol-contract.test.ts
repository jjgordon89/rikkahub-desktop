// Tool-call protocol contract: degenerate tool cards must never project to empty arguments or results.
// Two guards:
// - A (behavior): feed a degenerate tool card (empty input + empty output) through every wire path
//   and assert non-empty arguments and non-empty result content.
// - B (completeness): every file constructing protocol tool-call/result items must be registered.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { SessionManager } from "../../pi/packages/coding-agent/src/core/session-manager.ts";
import type { Message, Model, ToolPart } from "../foundation/types";
import { message } from "../foundation/utils";
import {
  appendAssistantApiMessages,
  claudeToolResultBlock,
  googleContentsFromApiMessages,
  responseApiMessagesFromUiMessages,
} from "../inference-engine/message-builder";
import { chatToolCallsFromNormalized, responseApiToolCallItems } from "../inference-engine/providers";
import { seedPiSessionFromHistory } from "../pi-engine/context-encoder";

/** Degenerate tool card: missing both arguments and output. */
const DEGENERATE: ToolPart = {
  type: "tool",
  toolCallId: "call_degenerate",
  toolName: "lookup",
  input: "",
  output: [],
  approvalState: { type: "auto" },
};

function assistantRow(): Message {
  return message("ASSISTANT", [DEGENERATE]) as Message;
}

function nonEmpty(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) {
    return value.length > 0 && value.every((entry) => {
      if (typeof entry === "string") return entry.trim().length > 0;
      if (entry && typeof entry === "object" && "text" in entry) return String((entry as { text?: unknown }).text ?? "").trim().length > 0;
      return true; // Non-text blocks (e.g. images) carry their own content
    });
  }
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return false;
}

describe("A behavior: degenerate tool cards never project to empty on any wire path", () => {
  test("Responses history encoding", () => {
    const items = responseApiMessagesFromUiMessages([assistantRow()]) as Array<Record<string, unknown>>;
    const call = items.find((item) => item.type === "function_call")!;
    const output = items.find((item) => item.type === "function_call_output")!;
    expect(nonEmpty(call.arguments)).toBe(true);
    expect(nonEmpty(output.output)).toBe(true);
    // call_id must match on both sides, otherwise upstream reports missing tool output.
    expect(call.call_id).toBe(output.call_id);
  });

  test("chat-completions history encoding + Google contents", () => {
    const items: Array<Record<string, unknown>> = [];
    appendAssistantApiMessages(items as never, assistantRow(), true);
    const assistantTurn = items.find((item) => Array.isArray(item.tool_calls))!;
    const toolTurn = items.find((item) => item.role === "tool")!;
    const toolCalls = assistantTurn.tool_calls as Array<{ function: { arguments: string } }>;
    expect(nonEmpty(toolCalls[0]!.function.arguments)).toBe(true);
    expect(nonEmpty(toolTurn.content)).toBe(true);

    // Google consumes the same intermediate layer: functionResponse result text must be non-empty.
    const contents = googleContentsFromApiMessages(items as never);
    const responseTurn = contents.find((entry) =>
      Array.isArray(entry.parts) && entry.parts.some((part) => part && typeof part === "object" && "functionResponse" in part),
    )!;
    const fr = (responseTurn.parts as Array<Record<string, any>>)[0]!.functionResponse;
    expect(nonEmpty(fr.response.result)).toBe(true);
  });

  test("Claude tool_result (Anthropic rejects empty text blocks)", () => {
    const block = claudeToolResultBlock({
      role: "tool",
      tool_call_id: DEGENERATE.toolCallId,
      content: "",
      _rikkahub_tool_output_parts: [],
    } as never);
    expect(nonEmpty(block.content)).toBe(true);
  });

  test("streaming continuation projection (encodeNextTurn)", () => {
    const normalized = [{ id: "call_degenerate", name: "lookup", arguments: "" }];
    expect(nonEmpty(responseApiToolCallItems(normalized)[0]!.arguments)).toBe(true);
    expect(nonEmpty(chatToolCallsFromNormalized(normalized)[0]!.function.arguments)).toBe(true);
  });

  test("pi engine (workspace mode) context encoding", () => {
    const manager = SessionManager.inMemory(process.cwd());
    seedPiSessionFromHistory({
      manager,
      history: [assistantRow()],
      model: { modelId: "m", inputModalities: ["TEXT"] } as unknown as Model,
    });
    const toolResult = manager.buildSessionContext().messages.find((entry) => entry.role === "toolResult")!;
    expect(nonEmpty((toolResult as { content: unknown }).content)).toBe(true);
  });
});

// ── B completeness: registered protocol construction files ───────────────────
// Files audited to project through tools/format.ts single-source helpers.
const REGISTERED_PROTOCOL_FILES: ReadonlySet<string> = new Set([
  // Provider message encoders: toolArgumentsJson + toolResultTextForApi / claudeBlocksFromUiParts.
  "inference-engine/message-builder.ts",
  // Gemini Interactions step construction.
  "inference-engine/interactions.ts",
  // Streaming tool-loop provider adapter layer.
  "inference-engine/providers.ts",
  // Approval continuation result replay.
  "conversations/orchestrator.ts",
  // Workspace engine: DB history -> pi messages.
  "pi-engine/context-encoder.ts",
]);

/** Protocol discriminators indicating tool-call/result construction. */
const PROTOCOL_MARKERS = [
  'type: "function_call"',
  'type: "function_call_output"',
  'type: "tool_result"',
  'role: "tool"',
  'role: "toolResult"',
  "functionResponse:",
] as const;

const SERVER_ROOT = join(import.meta.dir, "..");
const SKIP_DIRS = new Set(["node_modules", "scripts", "test-utils", "dist"]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    out.push(full);
  }
  return out;
}

describe("B completeness: protocol construction sites must be registered", () => {
  test("construction files match registry", () => {
    const found = new Set<string>();
    for (const file of sourceFiles(SERVER_ROOT)) {
      const source = readFileSync(file, "utf8");
      if (!PROTOCOL_MARKERS.some((marker) => source.includes(marker))) continue;
      found.add(relative(SERVER_ROOT, file).replaceAll("\\", "/"));
    }
    const unregistered = [...found].filter((file) => !REGISTERED_PROTOCOL_FILES.has(file)).sort();
    expect(
      unregistered,
      `Unregistered files constructing tool-call/result items:\n  ${unregistered.join("\n  ")}\n` +
        "Ensure arguments use toolArgumentsJson and results use toolResultTextForApi (or claudeBlocksFromUiParts), " +
        "then add them to REGISTERED_PROTOCOL_FILES.",
    ).toEqual([]);
    // Registry must not retain stale entries.
    const stale = [...REGISTERED_PROTOCOL_FILES].filter((file) => !found.has(file)).sort();
    expect(stale, `Stale registry entries (no longer construct protocol items):\n  ${stale.join("\n  ")}`).toEqual([]);
  });
});
