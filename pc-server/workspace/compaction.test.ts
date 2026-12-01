// workspace/compaction.test.ts — Unit tests for agent compaction input builder (pure functions, no IO).

import { describe, expect, test } from "bun:test";
import type { Message, ToolPart } from "../foundation/types";
import { agentSummaryAsText, buildAgentCompactionContext, extractAgentActivity, toolSummaryLine } from "./compaction";

function toolPart(toolName: string, input: Record<string, unknown>, overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    type: "tool",
    toolCallId: "call-1",
    toolName,
    input: JSON.stringify(input),
    output: [{ type: "text", text: "ok" }],
    approvalState: { type: "auto" },
    ...overrides,
  } as ToolPart;
}

function msg(parts: Message["parts"]): Message {
  return { role: "ASSISTANT", parts } as Message;
}

describe("toolSummaryLine", () => {
  test("produces readable single-line summaries for four tool types", () => {
    expect(toolSummaryLine(toolPart("read", { path: "src/a.ts" }))).toBe("[tool] read src/a.ts");
    expect(toolSummaryLine(toolPart("write", { path: "b.md" }))).toBe("[tool] write b.md");
    expect(toolSummaryLine(toolPart("edit", { path: "c.py" }))).toBe("[tool] edit c.py");
    expect(toolSummaryLine(toolPart("bash", { command: "npm test" }))).toBe("[tool] $ npm test");
  });

  test("recognizes Android tool aliases", () => {
    expect(toolSummaryLine(toolPart("workspace_read_file", { path: "x" }))).toBe("[tool] read x");
    expect(toolSummaryLine(toolPart("workspace_shell", { command: "ls" }))).toBe("[tool] $ ls");
  });

  test("annotates bash summary with structured exitCode", () => {
    const part = toolPart("bash", { command: "make" }, {
      output: [{ type: "text", text: "out", metadata: { workspace: { tool: "bash", details: { exitCode: 2 } } } }],
    });
    expect(toolSummaryLine(part)).toBe("[tool] $ make (exit 2)");
  });

  test("marks failed tools as failed and falls back to tool name for unknown tools", () => {
    const failed = toolPart("edit", { path: "a" }, { output: [{ error: "boom" }] });
    expect(toolSummaryLine(failed)).toBe("[tool] edit a (failed)");
    expect(toolSummaryLine(toolPart("mcp__server__thing", {}))).toBe("[tool] mcp__server__thing");
  });

  test("handles malformed input without throwing", () => {
    const broken = toolPart("read", {}, { input: "{not json" });
    expect(toolSummaryLine(broken)).toBe("[tool] read ?");
  });
});

describe("agentSummaryAsText", () => {
  test("returns original summary when there are no tool parts", () => {
    expect(agentSummaryAsText(msg([{ type: "text", text: "hi" }]), "[ASSISTANT]: hi")).toBe("[ASSISTANT]: hi");
  });

  test("appends tool summary lines after text summary", () => {
    const value = agentSummaryAsText(
      msg([{ type: "text", text: "done" }, toolPart("bash", { command: "ls" })]),
      "[ASSISTANT]: done",
    );
    expect(value).toBe("[ASSISTANT]: done\n[tool] $ ls");
  });
});

describe("extractAgentActivity", () => {
  test("groups by category, deduplicates preserving order, excludes failed writes from modified", () => {
    const activity = extractAgentActivity([
      msg([toolPart("read", { path: "a.ts" }), toolPart("read", { path: "a.ts" })]),
      msg([toolPart("edit", { path: "b.ts" }), toolPart("write", { path: "c.ts" }, { output: [{ error: "denied" }] })]),
      msg([toolPart("bash", { command: "bun test" })]),
    ]);
    expect(activity.readFiles).toEqual(["a.ts"]);
    expect(activity.modifiedFiles).toEqual(["b.ts"]);
    expect(activity.commands).toEqual(["bun test"]);
  });

  test("returns empty inventory when there is no tool activity", () => {
    const activity = extractAgentActivity([msg([{ type: "text", text: "chat only" }])]);
    expect(activity).toEqual({ readFiles: [], modifiedFiles: [], commands: [] });
  });
});

describe("buildAgentCompactionContext", () => {
  test("returns empty string for empty activity (does not pollute chat compaction prompt)", () => {
    expect(buildAgentCompactionContext({ readFiles: [], modifiedFiles: [], commands: [] })).toBe("");
  });

  test("injects structured inventory and truncates when overly long", () => {
    const text = buildAgentCompactionContext({
      readFiles: Array.from({ length: 60 }, (_, i) => `f${i}.ts`),
      modifiedFiles: ["m.ts"],
      commands: ["npm i"],
    });
    expect(text).toContain("Files read:");
    expect(text).toContain("…and 10 more");
    expect(text).toContain("Files modified:\n  - m.ts");
    expect(text).toContain("Commands run:\n  - npm i");
  });
});
