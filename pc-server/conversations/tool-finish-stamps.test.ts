// conversations/tool-finish-stamps.test.ts — Tests for finishToolParts and interrupted pending tool stamping.
import { describe, expect, test } from "bun:test";

import type { Conversation, Message, MessageNode, ToolPart } from "../foundation/types";
import { finishToolParts } from "../inference-engine/parts";
import { finishInterruptedPendingToolsInConversation } from "./helpers";

function makeMessage(parts: Message["parts"]): { conversation: Conversation; message: Message } {
  const message: Message = {
    id: "msg-1",
    role: "ASSISTANT",
    parts,
    annotations: [],
    createdAt: new Date().toISOString(),
    finishedAt: null,
    translation: null,
    modelId: "m1",
    usage: null,
  };
  const node: MessageNode = { id: "node-1", messages: [message], selectIndex: 0 };
  const conversation: Conversation = {
    id: "conv-1",
    assistantId: "a1",
    title: "t",
    messages: [node],
    isPinned: false,
    createAt: Date.now(),
    updateAt: Date.now(),
    systemPrompt: null,
    chatSuggestions: [],
  };
  return { conversation, message };
}

function toolPart(overrides: Partial<ToolPart> = {}): ToolPart {
  return {
    type: "tool",
    toolCallId: "call-1",
    toolName: "use_skill",
    input: "{}",
    output: [],
    approvalState: { type: "auto" },
    ...overrides,
  };
}

describe("finishToolParts", () => {
  test("stamps toolFinishedAt when output exists without stamp", () => {
    const { message } = makeMessage([toolPart({ output: [{ type: "text", text: "done" }] })]);
    finishToolParts(message);
    expect(typeof message.parts[0] && message.parts[0].type === "tool" && typeof (message.parts[0] as ToolPart).metadata?.toolFinishedAt === "string").toBe(true);
  });

  test("does not overwrite existing toolFinishedAt", () => {
    const original = "2026-01-01T00:00:00.000Z";
    const { message } = makeMessage([
      toolPart({ output: [{ type: "text", text: "done" }], metadata: { toolFinishedAt: original } }),
    ]);
    finishToolParts(message);
    expect((message.parts[0] as ToolPart).metadata?.toolFinishedAt).toBe(original);
  });

  test("does not stamp in-flight parts without output", () => {
    const { message } = makeMessage([toolPart()]);
    finishToolParts(message);
    expect((message.parts[0] as ToolPart).metadata?.toolFinishedAt).toBeUndefined();
  });

  test("skips pending approval cards", () => {
    // Pending card is not stamped even if it has a {pending} placeholder output
    const { message } = makeMessage([
      toolPart({
        approvalState: { type: "pending" },
        output: [{ error: "pending approval" } as never],
      }),
    ]);
    finishToolParts(message);
    expect((message.parts[0] as ToolPart).metadata?.toolFinishedAt).toBeUndefined();
  });

  test("is idempotent on repeated calls", () => {
    const { message } = makeMessage([toolPart({ output: [{ type: "text", text: "done" }] })]);
    finishToolParts(message);
    const stamped = (message.parts[0] as ToolPart).metadata?.toolFinishedAt;
    finishToolParts(message);
    expect((message.parts[0] as ToolPart).metadata?.toolFinishedAt).toBe(stamped);
  });
});

describe("finishInterruptedPendingToolsInConversation", () => {
  test("marks pending cards denied with output and stamps toolFinishedAt", () => {
    const { conversation } = makeMessage([toolPart({ approvalState: { type: "pending" } })]);
    const changed = finishInterruptedPendingToolsInConversation(conversation);
    expect(changed).toBe(true);
    const part = conversation.messages[0].messages[0].parts[0] as ToolPart;
    expect(part.approvalState.type).toBe("denied");
    expect(Array.isArray(part.output) && part.output.length > 0).toBe(true);
    expect(typeof part.metadata?.toolFinishedAt === "string").toBe(true);
  });

  test("leaves messages without pending cards untouched", () => {
    const { conversation } = makeMessage([toolPart({ output: [{ type: "text", text: "done" }], metadata: { toolFinishedAt: "2026-01-01T00:00:00.000Z" } })]);
    expect(finishInterruptedPendingToolsInConversation(conversation)).toBe(false);
  });
});
