// tools/format.ts — Tool result formatting and input parsing (pure functions)

import { id, isRecord, textFromParts } from "../foundation/utils";
import type { JsonValue, ToolErrorOutput, ToolOutputEntry } from "../foundation/types";

export function parseToolInput(value: unknown): Record<string, JsonValue> {
  if (isRecord(value)) return value as Record<string, JsonValue>;
  if (typeof value !== "string") return {};
  const trimmed = value.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return isRecord(parsed) ? (parsed as Record<string, JsonValue>) : {};
  } catch {
    return {};
  }
}

/** Single projection from tool card input -> upstream `arguments`. Normalizes empty/blank to "{}". */
export function toolArgumentsJson(input: unknown): string {
  const text = typeof input === "string" ? input.trim() : "";
  return text || "{}";
}

export function toolExecutionErrorPayload(err: unknown): ToolErrorOutput {
  if (err instanceof Error) {
    return {
      error: `[${err.name || "Error"}] ${err.message}${err.stack ? `\n${err.stack}` : ""}`,
    };
  }
  return { error: String(err) };
}

export function openAiToolOutput(parts: ToolOutputEntry[]): string {
  const text = textFromParts(parts);
  if (text) return text;
  return parts.length ? JSON.stringify(parts) : "";
}

export function toolOutputForApproval(part: Record<string, unknown>): string {
  const approvalState = isRecord(part.approvalState) ? part.approvalState : { type: "auto" };
  const type = String(approvalState.type ?? "auto");
  if (type === "answered") return String(approvalState.answer ?? "");
  if (type === "denied") {
    const reason = String(approvalState.reason ?? "").trim() || "No reason provided";
    return JSON.stringify({ error: `Tool execution denied by user. Reason: ${reason}` });
  }
  return "";
}

export function resolvedToolOutput(part: Record<string, unknown>): string {
  const output = Array.isArray(part.output) ? part.output : [];
  const fromOutput = openAiToolOutput(output as ToolOutputEntry[]);
  if (fromOutput) return fromOutput;
  return toolOutputForApproval(part);
}

/** Single projection from tool card -> upstream tool result text. Never returns empty string;
 *  uses UNRESOLVED_TOOL_RESULT_TEXT (shared with pi context-encoder) when output is absent. */
export function toolResultTextForApi(part: Record<string, unknown>): string {
  return resolvedToolOutput(part) || UNRESOLVED_TOOL_RESULT_TEXT;
}

/** Deterministic placeholder when a tool call has no recorded result (must match pi context-encoder). */
export const UNRESOLVED_TOOL_RESULT_TEXT = "Tool execution was interrupted before producing a result.";

export function apiToolCallFromPart(part: Record<string, unknown>) {
  return {
    id: String(part.toolCallId ?? id()),
    type: "function" as const,
    function: {
      name: String(part.toolName ?? ""),
      arguments: toolArgumentsJson(part.input),
    },
  };
}
