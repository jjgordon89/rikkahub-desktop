// conversations/generation-apply — issue #59 per-tool timestamp lock.
// Previously tool cards used message-level createdAt/finishedAt so elapsed time kept ticking
// after tool completion. Locks the new contract:
// - tool card creation sets metadata.toolStartedAt;
// - final tool_result (final omitted/true) sets metadata.toolFinishedAt once (never overwrites);
// - partial (final:false) and pending sentinels update output without setting toolFinishedAt.
import { describe, expect, test } from "bun:test";

import type { Conversation, Message, MessageNode } from "../foundation/types";
import { createGenerationEventApplier } from "./generation-apply";

function makeTarget() {
  const message: Message = {
    id: "msg-1",
    role: "ASSISTANT",
    parts: [],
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
  return { conversation, node, message };
}

function toolPartOf(message: Message) {
  const part = message.parts.find((p) => p.type === "tool");
  if (!part || part.type !== "tool") throw new Error("tool part not found");
  return part;
}

describe("generation-apply: per-tool timestamps (issue #59)", () => {
  test("sets toolStartedAt on creation and toolFinishedAt on final tool_result", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c1", toolName: "use_skill", input: "{}", approvalState: { type: "auto" } });
    const startedAt = toolPartOf(target.message).metadata?.toolStartedAt;
    expect(typeof startedAt).toBe("string");

    apply({ kind: "tool_result", toolCallId: "c1", output: [{ type: "text", text: "ok" }] });
    const meta = toolPartOf(target.message).metadata as Record<string, unknown>;
    expect(typeof meta.toolFinishedAt).toBe("string");
    // Start timestamp must not drift on final frame
    expect(meta.toolStartedAt).toBe(startedAt);
  });

  test("partial (final:false) updates output without setting toolFinishedAt", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c2", toolName: "bash", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c2", output: [{ type: "text", text: "partial" }], final: false });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBeUndefined();
    expect(part.output).toEqual([{ type: "text", text: "partial" }]);
  });

  test("pending sentinel (ask_user) does not set toolFinishedAt", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c3", toolName: "ask_user", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c3", output: [{ pending: true }] });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBeUndefined();
    // Frozen only after final tool_result (map replaces part, re-fetch reference)
    apply({ kind: "tool_result", toolCallId: "c3", output: [{ type: "text", text: '{"answers":{}}' }] });
    expect(typeof toolPartOf(target.message).metadata?.toolFinishedAt).toBe("string");
  });

  test("toolFinishedAt is write-once: repeated final frame preserves first timestamp", () => {
    const target = makeTarget();
    const apply = createGenerationEventApplier(target);
    apply({ kind: "tool_call_created", toolCallId: "c4", toolName: "read", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "tool_result", toolCallId: "c4", output: [{ type: "text", text: "v1" }] });
    const first = toolPartOf(target.message).metadata?.toolFinishedAt;
    apply({ kind: "tool_result", toolCallId: "c4", output: [{ type: "text", text: "v2" }] });
    const part = toolPartOf(target.message);
    expect(part.metadata?.toolFinishedAt).toBe(first);
    expect(part.output).toEqual([{ type: "text", text: "v2" }]); // output still updates on subsequent frame
  });
});

describe("generation-apply: live target view (steer boundary rebinding)", () => {
  test("events after rebind write to new message without mutating old message", () => {
    // Regression (2026-09-20): caching target at creation caused post-steer deltas to write into ai_1
    // instead of ai_2. Lock: resolve target dynamically on every event.
    const first = makeTarget();
    const second = makeTarget();
    second.message.id = "msg-2";
    second.node.id = "node-2";
    let current = { node: first.node, message: first.message };
    const apply = createGenerationEventApplier({
      conversation: first.conversation,
      get node() {
        return current.node;
      },
      get message() {
        return current.message;
      },
    });

    apply({ kind: "text_delta", text: "First segment" });
    current = { node: second.node, message: second.message };
    apply({ kind: "text_delta", text: "Second segment" });
    apply({ kind: "tool_call_created", toolCallId: "t-after", toolName: "read", input: "{}", approvalState: { type: "auto" } });
    apply({ kind: "usage", usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 } });

    expect(first.message.parts).toEqual([{ type: "text", text: "First segment" }]);
    expect(first.message.usage).toBeNull();
    expect(second.message.parts.map((p) => p.type)).toEqual(["text", "tool"]);
    expect(second.message.parts[0]).toEqual({ type: "text", text: "Second segment" });
    expect((second.message.usage as { totalTokens?: number } | null)?.totalTokens).toBe(3);
  });
});
