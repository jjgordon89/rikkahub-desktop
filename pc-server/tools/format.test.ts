// tools/format unit tests: input parsing, output serialization, and fallback precedence.
import { describe, expect, test } from "bun:test";

import {
  UNRESOLVED_TOOL_RESULT_TEXT,
  apiToolCallFromPart,
  openAiToolOutput,
  parseToolInput,
  resolvedToolOutput,
  toolArgumentsJson,
  toolExecutionErrorPayload,
  toolOutputForApproval,
  toolResultTextForApi,
} from "./format";

describe("parseToolInput", () => {
  test("returns objects as-is, parses JSON strings, falls back to empty object on garbage", () => {
    expect(parseToolInput({ a: 1 })).toEqual({ a: 1 });
    expect(parseToolInput('{"q":"x"}')).toEqual({ q: "x" });
    expect(parseToolInput("not json")).toEqual({});
    expect(parseToolInput("")).toEqual({});
    expect(parseToolInput(42)).toEqual({});
    expect(parseToolInput('["array"]')).toEqual({});
  });
});

// Normalization guard: empty/blank ToolPart.input must normalize to "{}" (not pass "" through).
describe("toolArgumentsJson", () => {
  test("empty/blank/non-string normalizes to \"{}\"", () => {
    expect(toolArgumentsJson("")).toBe("{}");
    expect(toolArgumentsJson("   ")).toBe("{}");
    expect(toolArgumentsJson("\n\t")).toBe("{}");
    expect(toolArgumentsJson(undefined)).toBe("{}");
    expect(toolArgumentsJson(null)).toBe("{}");
  });

  test("preserves real arguments (trimmed, structure intact)", () => {
    expect(toolArgumentsJson('{"q":"x"}')).toBe('{"q":"x"}');
    expect(toolArgumentsJson('  {"q":1}  ')).toBe('{"q":1}');
    // Does not repair partial JSON; only guarantees non-empty string.
    expect(toolArgumentsJson('{"q":')).toBe('{"q":');
  });
});

describe("toolExecutionErrorPayload", () => {
  test("Error includes name and message ({error} legacy shape)", () => {
    const payload = toolExecutionErrorPayload(new Error("boom"));
    expect(payload.error).toContain("[Error] boom");
    expect(payload.type).toBeUndefined();
  });

  test("non-Error converts to string", () => {
    expect(toolExecutionErrorPayload("oops")).toEqual({ error: "oops" });
  });
});

describe("openAiToolOutput", () => {
  test("prefers text when text part is present", () => {
    expect(openAiToolOutput([{ type: "text", text: "result" }])).toBe("result");
  });

  test("JSON-serializes output when no text part; empty array returns empty string", () => {
    expect(openAiToolOutput([{ error: "boom" }])).toBe('[{"error":"boom"}]');
    expect(openAiToolOutput([])).toBe("");
  });
});

describe("toolOutputForApproval / resolvedToolOutput", () => {
  test("answered returns answer, denied returns error JSON with reason, auto returns empty", () => {
    expect(toolOutputForApproval({ approvalState: { type: "answered", answer: "42" } })).toBe("42");
    const denied = toolOutputForApproval({ approvalState: { type: "denied", reason: "no" } });
    expect(JSON.parse(denied)).toEqual({ error: "Tool execution denied by user. Reason: no" });
    expect(toolOutputForApproval({ approvalState: { type: "auto" } })).toBe("");
  });

  test("denied without reason uses placeholder", () => {
    const denied = toolOutputForApproval({ approvalState: { type: "denied", reason: "" } });
    expect(denied).toContain("No reason provided");
  });

  test("resolvedToolOutput prefers real output, falls back to approval state", () => {
    expect(
      resolvedToolOutput({ output: [{ type: "text", text: "real" }], approvalState: { type: "answered", answer: "x" } }),
    ).toBe("real");
    expect(
      resolvedToolOutput({ output: [], approvalState: { type: "answered", answer: "fallback" } }),
    ).toBe("fallback");
  });
});

// Fallback for tool results before sending upstream: never emit empty string.
describe("toolResultTextForApi", () => {
  test("passes through real or approval-derived output unchanged", () => {
    expect(toolResultTextForApi({ output: [{ type: "text", text: "real" }] })).toBe("real");
    expect(toolResultTextForApi({ output: [], approvalState: { type: "answered", answer: "42" } })).toBe("42");
  });

  test("returns deterministic placeholder when both output and approval are absent", () => {
    expect(toolResultTextForApi({ output: [], approvalState: { type: "auto" } })).toBe(UNRESOLVED_TOOL_RESULT_TEXT);
    expect(toolResultTextForApi({})).toBe(UNRESOLVED_TOOL_RESULT_TEXT);
    expect(toolResultTextForApi({ output: [], approvalState: { type: "pending" } }).length).toBeGreaterThan(0);
  });
});

describe("apiToolCallFromPart", () => {
  test("builds OpenAI tool_call echo from tool part", () => {
    const call = apiToolCallFromPart({ toolCallId: "id1", toolName: "search", input: '{"q":"x"}' });
    expect(call).toEqual({
      id: "id1",
      type: "function",
      function: { name: "search", arguments: '{"q":"x"}' },
    });
  });

  test("falls back to empty object string when input is missing", () => {
    const call = apiToolCallFromPart({ toolCallId: "id2", toolName: "t" });
    expect(call.function.arguments).toBe("{}");
  });

  test("normalizes empty string input to \"{}\"", () => {
    expect(apiToolCallFromPart({ toolCallId: "id3", toolName: "t", input: "" }).function.arguments).toBe("{}");
  });
});
