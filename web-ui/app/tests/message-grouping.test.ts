// tests/message-grouping.test.ts — message grouping and workspace action failure detection
//
// Grouping contract: consecutive reasoning/tools merge into one thinking card;
// only items needing user attention (pending approval / failed workspace action) break out;
// body content (text/media/loading) splits cards.
import { describe, expect, test } from "bun:test";

import { groupMessageParts, thinkingBlockKey } from "~/lib/message-grouping";
import { isFailedWorkspaceAction } from "~/lib/workspace-tool-model";
import type { ReasoningPart, TextPart, ToolPart } from "~/types";

let seq = 0;
function tool(toolName: string, over: Partial<ToolPart> = {}): ToolPart {
  seq += 1;
  return {
    type: "tool",
    toolCallId: `call-${seq}`,
    toolName,
    input: "{}",
    output: [],
    approvalState: { type: "auto" },
    ...over,
  };
}

function bashWithExit(exitCode: number, text = ""): ToolPart {
  return tool("bash", {
    output: [
      {
        type: "text",
        text,
        metadata: { workspace: { details: { exitCode } } },
      },
    ],
  });
}

function reasoning(): ReasoningPart {
  return { type: "reasoning", reasoning: "thinking..." };
}

function text(content = "reply body"): TextPart {
  return { type: "text", text: content };
}

describe("isFailedWorkspaceAction: terminal failure detection", () => {
  test("non-workspace tools and read-only read never fail (even with error payload)", () => {
    expect(isFailedWorkspaceAction(tool("search_web", { output: [{ error: "boom" }] }))).toBe(false);
    expect(isFailedWorkspaceAction(tool("read", { output: [{ error: "boom" }] }))).toBe(false);
  });

  test("denied action counts as failed immediately", () => {
    expect(
      isFailedWorkspaceAction(tool("write", { approvalState: { type: "denied", reason: "no" } })),
    ).toBe(true);
  });

  test("error payload counts as failed, including Android alias toolNames", () => {
    expect(isFailedWorkspaceAction(tool("edit", { output: [{ error: "no match" }] }))).toBe(true);
    expect(
      isFailedWorkspaceAction(tool("workspace_shell", { output: [{ error: "spawn failed" }] })),
    ).toBe(true);
  });

  test("bash fails on non-zero exit code and succeeds on zero", () => {
    expect(isFailedWorkspaceAction(bashWithExit(1, "err"))).toBe(true);
    expect(isFailedWorkspaceAction(bashWithExit(0, "ok"))).toBe(false);
  });

  test("non-terminal actions do not fail: empty output or streaming text without structured exitCode", () => {
    expect(isFailedWorkspaceAction(tool("bash"))).toBe(false);
    expect(
      isFailedWorkspaceAction(tool("bash", { output: [{ type: "text", text: "partial..." }] })),
    ).toBe(false);
  });
});

describe("groupMessageParts: merged drawer grouping", () => {
  test("merges consecutive reasoning, regular tools, and succeeded actions into one thinking block", () => {
    const blocks = groupMessageParts([
      reasoning(),
      tool("read"),
      tool("write", { output: [{ type: "text", text: "Successfully wrote 10 bytes" }] }),
      bashWithExit(0, "done"),
      reasoning(),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("thinking");
    expect(blocks[0]?.type === "thinking" && blocks[0].steps).toHaveLength(5);
  });

  test("body content splits blocks: thinking -> text -> action yields two blocks around content", () => {
    const blocks = groupMessageParts([reasoning(), text(), bashWithExit(0)]);
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "content", "thinking"]);
  });

  test("extracts terminal failed action as failedWorkspaceAction and splits chain", () => {
    const failed = bashWithExit(1, "boom");
    const blocks = groupMessageParts([reasoning(), tool("read"), failed, reasoning(), bashWithExit(0)]);
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "failedWorkspaceAction", "thinking"]);
    expect(blocks[1]?.type === "failedWorkspaceAction" && blocks[1].tool.toolCallId).toBe(
      failed.toolCallId,
    );
  });

  test("extracts pending approval tool as pendingTool", () => {
    const blocks = groupMessageParts([reasoning(), tool("bash", { approvalState: { type: "pending" } })]);
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "pendingTool"]);
  });

  test("extracts denied action as failed instead of keeping in chain", () => {
    const blocks = groupMessageParts([
      tool("edit", { approvalState: { type: "denied", reason: "dangerous" } }),
    ]);
    expect(blocks.map((b) => b.type)).toEqual(["failedWorkspaceAction"]);
  });

  test("keeps in-progress action in chain until failure arrives", () => {
    const runningBlocks = groupMessageParts([reasoning(), tool("bash")]);
    expect(runningBlocks.map((b) => b.type)).toEqual(["thinking"]);

    const failedBlocks = groupMessageParts([reasoning(), bashWithExit(127)]);
    expect(failedBlocks.map((b) => b.type)).toEqual(["thinking", "failedWorkspaceAction"]);
  });

  test("treats loading placeholder as content and splits chain", () => {
    const blocks = groupMessageParts([reasoning(), { type: "loading" }]);
    expect(blocks.map((b) => b.type)).toEqual(["thinking", "content"]);
  });
});

describe("thinkingBlockKey: stable block identity", () => {
  function firstThinking(blocks: ReturnType<typeof groupMessageParts>) {
    const block = blocks.find((b) => b.type === "thinking");
    if (!block || block.type !== "thinking") throw new Error("expect thinking block");
    return block;
  }

  test("uses toolCallId for leading tool and createdAt for leading reasoning", () => {
    const call = tool("read");
    expect(thinkingBlockKey(firstThinking(groupMessageParts([call, reasoning()])))).toBe(
      `tool-${call.toolCallId}`,
    );

    const withTime: ReasoningPart = { type: "reasoning", reasoning: "x", createdAt: "2026-09-05T12:00:00Z" };
    expect(thinkingBlockKey(firstThinking(groupMessageParts([withTime])))).toBe(
      "reasoning-2026-09-05T12:00:00Z",
    );
  });

  test("falls back to first part index when leading step has no ID", () => {
    const blocks = groupMessageParts([text(), reasoning()]);
    expect(thinkingBlockKey(firstThinking(blocks))).toBe("part-1");
  });

  test("regression: existing block identity stays stable when new events append or failed blocks split chain", () => {
    const first = tool("read");
    const before = groupMessageParts([first, reasoning()]);
    const keyBefore = thinkingBlockKey(firstThinking(before));

    // Streaming continues: failed action breaks out + new reasoning; first block key must stay unchanged
    const after = groupMessageParts([first, reasoning(), bashWithExit(1), reasoning()]);
    expect(thinkingBlockKey(firstThinking(after))).toBe(keyBefore);

    // Second block created by the split gets its own stable identity
    const tails = after.filter((b) => b.type === "thinking");
    expect(tails).toHaveLength(2);
    expect(tails[1]?.type === "thinking" && thinkingBlockKey(tails[1])).not.toBe(keyBefore);
  });
});
