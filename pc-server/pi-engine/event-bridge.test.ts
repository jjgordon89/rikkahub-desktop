// pi-engine/event-bridge.test.ts — Event bridge contract tests (P2, pi upgrade regression gate)
//
// Two-layer lock:
// 1) Pure mapping: pi event samples -> expected GenerationEvent sequence (typed against vendored pi,
//    so pi upgrades changing event shapes fail to compile, complementing the bridge's never exhaustiveness);
// 2) Replay: samples flow through bridge + shared applier (conversations/generation-apply) into a
//    real Message, asserting the final part sequence (plan §6 P2-4).

import { describe, expect, test } from "bun:test";

import type { AgentSessionEvent } from "../../pi/packages/coding-agent/src/core/agent-session.ts";
import type { AssistantMessage, AssistantMessageEvent, ToolCall, Usage } from "../../pi/packages/ai/src/types.ts";
import type { Conversation, Message, MessageNode, ToolOutputEntry, ToolPart } from "../foundation/types";
import type { GenerationEvent } from "../inference-engine/events";
import { createGenerationEventApplier } from "../conversations/generation-apply";
import { message } from "../foundation/utils";
import { clearAppErrors, recentAppErrors } from "../observability/app-errors";
import { createPiEventBridge, mapPiToolContent, mapPiUsage } from "./event-bridge";

// ----- pi event sample factories (shapes locked at compile time by vendored pi types) -----

function usage(partial: Partial<Usage> = {}): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...partial,
  };
}

function assistantMessage(content: AssistantMessage["content"], partial: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-completions",
    provider: "test-provider",
    model: "test-model",
    usage: usage(),
    stopReason: "stop",
    timestamp: 0,
    ...partial,
  };
}

function toolCall(id: string, name: string, args: Record<string, unknown>): ToolCall {
  return { type: "toolCall", id, name, arguments: args };
}

function update(partial: AssistantMessage, ev: AssistantMessageEvent): AgentSessionEvent {
  return { type: "message_update", message: partial, assistantMessageEvent: ev };
}

// ----- 1) Pure mapping -----

describe("pi event bridge: pure mapping", () => {
  test("text delta -> text_delta; thinking delta -> reasoning_delta; empty deltas dropped", () => {
    const bridge = createPiEventBridge();
    const partial = assistantMessage([{ type: "text", text: "He" }], { stopReason: "pending" });
    expect(bridge.handle(update(partial, { type: "text_delta", contentIndex: 0, delta: "He", partial })))
      .toEqual([{ kind: "text_delta", text: "He" }]);
    expect(bridge.handle(update(partial, { type: "thinking_delta", contentIndex: 0, delta: "reasoning", partial })))
      .toEqual([{ kind: "reasoning_delta", text: "reasoning" }]);
    expect(bridge.handle(update(partial, { type: "text_delta", contentIndex: 0, delta: "", partial }))).toEqual([]);
  });

  test("streaming tool call: creates card once id/name ready, accumulates arg deltas, settles idempotently", () => {
    const bridge = createPiEventBridge();
    const call = toolCall("call-1", "read", {});
    const partial = assistantMessage([call], { stopReason: "pending" });
    expect(bridge.handle(update(partial, { type: "toolcall_start", contentIndex: 0, partial }))).toEqual([
      { kind: "tool_call_created", toolCallId: "call-1", toolName: "read", input: "", approvalState: { type: "auto" } },
    ]);
    expect(bridge.handle(update(partial, { type: "toolcall_delta", contentIndex: 0, delta: '{"path":', partial })))
      .toEqual([{ kind: "tool_input_delta", toolCallId: "call-1", input: '{"path":' }]);
    expect(bridge.handle(update(partial, { type: "toolcall_delta", contentIndex: 0, delta: '"a.txt"}', partial })))
      .toEqual([{ kind: "tool_input_delta", toolCallId: "call-1", input: '{"path":"a.txt"}' }]);
    const finalCall = toolCall("call-1", "read", { path: "a.txt" });
    expect(bridge.handle(update(partial, { type: "toolcall_end", contentIndex: 0, toolCall: finalCall, partial })))
      .toEqual([
        {
          kind: "tool_call_created",
          toolCallId: "call-1",
          toolName: "read",
          input: '{"path":"a.txt"}',
          approvalState: { type: "auto" },
        },
      ]);
  });

  test("streaming tool block with unknown id skips empty card and falls back on end", () => {
    const bridge = createPiEventBridge();
    const pending = toolCall("", "", {});
    const partial = assistantMessage([pending], { stopReason: "pending" });
    expect(bridge.handle(update(partial, { type: "toolcall_start", contentIndex: 0, partial }))).toEqual([]);
    expect(bridge.handle(update(partial, { type: "toolcall_delta", contentIndex: 0, delta: "{", partial }))).toEqual([]);
    const finalCall = toolCall("call-9", "bash", { command: "ls" });
    const events = bridge.handle(update(partial, { type: "toolcall_end", contentIndex: 0, toolCall: finalCall, partial }));
    expect(events).toEqual([
      {
        kind: "tool_call_created",
        toolCallId: "call-9",
        toolName: "bash",
        input: '{"command":"ls"}',
        approvalState: { type: "auto" },
      },
    ]);
  });

  test("tool execution lifecycle: idempotent start, full snapshot update, terminal end", () => {
    const bridge = createPiEventBridge();
    expect(bridge.handle({ type: "tool_execution_start", toolCallId: "call-2", toolName: "read", args: { path: "b" } }))
      .toEqual([
        { kind: "tool_call_created", toolCallId: "call-2", toolName: "read", input: '{"path":"b"}', approvalState: { type: "auto" } },
      ]);
    expect(
      bridge.handle({
        type: "tool_execution_update",
        toolCallId: "call-2",
        toolName: "read",
        args: { path: "b" },
        partialResult: { content: [{ type: "text", text: "partial" }], details: undefined },
      }),
      // issue #59: partial snapshot carries final:false (applier does not record tool end timestamp).
    ).toEqual([{ kind: "tool_result", toolCallId: "call-2", output: [{ type: "text", text: "partial" }], final: false }]);
    expect(
      bridge.handle({
        type: "tool_execution_end",
        toolCallId: "call-2",
        toolName: "read",
        result: { content: [{ type: "text", text: "done" }], details: undefined },
        isError: false,
      }),
    ).toEqual([{ kind: "tool_result", toolCallId: "call-2", output: [{ type: "text", text: "done" }] }]);
  });

  test("tool failure -> legacy contract {error} payload", () => {
    const bridge = createPiEventBridge();
    bridge.handle({ type: "tool_execution_start", toolCallId: "call-3", toolName: "bash", args: {} });
    expect(
      bridge.handle({
        type: "tool_execution_end",
        toolCallId: "call-3",
        toolName: "bash",
        result: { content: [{ type: "text", text: "boom" }], details: undefined },
        isError: true,
      }),
    ).toEqual([{ kind: "tool_result", toolCallId: "call-3", output: [{ error: "boom" }] }]);
  });

  test("details.app.output takes precedence over content: preserves structured output (incl. images) + source tag", () => {
    const bridge = createPiEventBridge();
    bridge.handle({ type: "tool_execution_start", toolCallId: "call-app", toolName: "search_web", args: {} });
    const appOutput: ToolOutputEntry[] = [
      { type: "text", text: "1. Result" },
      { type: "image", url: "/api/files/img-1.png" },
    ];
    expect(
      bridge.handle({
        type: "tool_execution_end",
        toolCallId: "call-app",
        toolName: "search_web",
        result: { content: [{ type: "text", text: "model-facing text" }], details: { app: { output: appOutput } } },
        isError: false,
      }),
    ).toEqual([
      {
        kind: "tool_result",
        toolCallId: "call-app",
        // P7: first item in app channel carries pi:{src:"app"} metadata (used during DB->pi rebuild);
        // remaining items untouched; UI ignores unknown metadata.
        output: [
          { type: "text", text: "1. Result", metadata: { pi: { src: "app" } } },
          { type: "image", url: "/api/files/img-1.png" },
        ],
      },
    ]);
  });

  test("bash_execution_update: explicit id accumulates; no id routes to sole active tool; ambiguous/untracked dropped", () => {
    const bridge = createPiEventBridge();
    // Untracked: dropped (session-level "!" bash belongs to no tool card)
    expect(bridge.handle({ type: "bash_execution_update", id: "nobody", delta: "x" })).toEqual([]);
    bridge.handle({ type: "tool_execution_start", toolCallId: "call-4", toolName: "bash", args: {} });
    expect(bridge.handle({ type: "bash_execution_update", id: "call-4", delta: "line1\n" }))
      .toEqual([{ kind: "tool_result", toolCallId: "call-4", output: [{ type: "text", text: "line1\n" }], final: false }]);
    // No id: sole active tool -> routed to it, output accumulated
    expect(bridge.handle({ type: "bash_execution_update", delta: "line2" }))
      .toEqual([{ kind: "tool_result", toolCallId: "call-4", output: [{ type: "text", text: "line1\nline2" }], final: false }]);
    // Second tool starts -> ambiguous without id, dropped
    bridge.handle({ type: "tool_execution_start", toolCallId: "call-5", toolName: "read", args: {} });
    expect(bridge.handle({ type: "bash_execution_update", delta: "?" })).toEqual([]);
  });

  test("bash delta channel yields to partial-result channel (prevents double writes)", () => {
    const bridge = createPiEventBridge();
    bridge.handle({ type: "tool_execution_start", toolCallId: "call-6", toolName: "bash", args: {} });
    bridge.handle({
      type: "tool_execution_update",
      toolCallId: "call-6",
      toolName: "bash",
      args: {},
      partialResult: { content: [{ type: "text", text: "snapshot" }], details: undefined },
    });
    expect(bridge.handle({ type: "bash_execution_update", id: "call-6", delta: "raw" })).toEqual([]);
  });

  test("message_end(assistant) -> engine_fidelity first + usage mapping + final text/stopReason in outcome", () => {
    const bridge = createPiEventBridge();
    const final = assistantMessage([{ type: "text", text: "answer" }], {
      usage: usage({ input: 100, output: 20, cacheRead: 60, cacheWrite: 10, totalTokens: 190 }),
    });
    expect(bridge.handle({ type: "message_end", message: final })).toEqual([
      {
        kind: "engine_fidelity",
        message: {
          msg: 0,
          api: "openai-completions",
          provider: "test-provider",
          model: "test-model",
          blocks: [{ type: "text", len: 6 }],
        },
      },
      { kind: "usage", usage: { promptTokens: 170, completionTokens: 20, totalTokens: 190, cachedTokens: 60 } },
    ]);
    const outcome = bridge.outcome();
    expect(outcome.text).toBe("answer");
    expect(outcome.stopReason).toBe("stop");
    expect(outcome.errorMessage).toBeNull();
  });

  test("engine_fidelity (P7): captures block structure/signatures/redacted per block, increments seq across message_end", () => {
    const bridge = createPiEventBridge();
    const first = bridge.handle({
      type: "message_end",
      message: assistantMessage(
        [
          { type: "thinking", thinking: "reasoning", thinkingSignature: "sig-1" },
          { type: "thinking", thinking: "", thinkingSignature: "enc-payload", redacted: true },
          toolCall("call-f", "bash", { command: "ls" }),
        ],
        { stopReason: "toolUse" },
      ),
    });
    expect(first[0]).toEqual({
      kind: "engine_fidelity",
      message: {
        msg: 0,
        api: "openai-completions",
        provider: "test-provider",
        model: "test-model",
        blocks: [
          { type: "thinking", len: 9, sig: "sig-1" },
          { type: "thinking", len: 0, sig: "enc-payload", redacted: true },
          { type: "toolCall", toolCallId: "call-f" },
        ],
      },
    });
    const second = bridge.handle({
      type: "message_end",
      message: assistantMessage([{ type: "text", text: "done" }]),
    });
    expect(second[0]).toEqual({
      kind: "engine_fidelity",
      message: {
        msg: 1,
        api: "openai-completions",
        provider: "test-provider",
        model: "test-model",
        blocks: [{ type: "text", len: 4 }],
      },
    });
  });

  test("upstream failure: stopReason=error and errorMessage recorded in outcome", () => {
    const bridge = createPiEventBridge();
    const failed = assistantMessage([], { stopReason: "error", errorMessage: "429 too many requests" });
    bridge.handle({ type: "message_end", message: failed });
    expect(bridge.outcome().stopReason).toBe("error");
    expect(bridge.outcome().errorMessage).toBe("429 too many requests");
  });

  test("lifecycle/session state events emit no part operations", () => {
    const bridge = createPiEventBridge();
    const silent: AgentSessionEvent[] = [
      { type: "agent_start" },
      { type: "turn_start" },
      { type: "message_start", message: assistantMessage([]) },
      { type: "turn_end", message: assistantMessage([]), toolResults: [] },
      { type: "agent_end", messages: [], willRetry: false },
      { type: "agent_settled" },
      { type: "queue_update", steering: [], followUp: [] },
      { type: "session_info_changed", name: undefined },
      { type: "thinking_level_changed", level: "off" },
      { type: "summarization_retry_attempt_start", source: "branchSummary" },
      { type: "bash_execution_update", delta: "orphan" },
    ];
    for (const event of silent) expect(bridge.handle(event)).toEqual([]);
  });

  test("compaction/auto-retry/summary-retry -> transient engine_status (P5)", () => {
    const bridge = createPiEventBridge();
    expect(bridge.handle({ type: "compaction_start", reason: "threshold" })).toEqual([
      { kind: "engine_status", status: { busy: true, phase: "compacting", reason: "threshold" } },
    ]);
    expect(bridge.handle({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false })).toEqual([
      { kind: "engine_status", status: { busy: false } },
    ]);
    expect(bridge.handle({ type: "auto_retry_start", attempt: 2, maxAttempts: 4, delayMs: 100, errorMessage: "x" })).toEqual([
      { kind: "engine_status", status: { busy: true, phase: "retrying", attempt: 2, maxAttempts: 4 } },
    ]);
    expect(bridge.handle({ type: "auto_retry_end", success: true, attempt: 2 })).toEqual([
      { kind: "engine_status", status: { busy: false } },
    ]);
    expect(bridge.handle({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "x" })).toEqual([
      { kind: "engine_status", status: { busy: true, phase: "compacting" } },
    ]);
    expect(bridge.handle({ type: "summarization_retry_finished" })).toEqual([
      { kind: "engine_status", status: { busy: false } },
    ]);
  });

  test("compaction failure (pi 0.84.2 compaction_end.errorMessage) -> reports auto compaction; skips manual/success/abort", () => {
    clearAppErrors();
    const bridge = createPiEventBridge();
    // Auto compaction (threshold/overflow) failure: clears status bar and reports errorMessage to error center
    // (severity error; user must know compaction failed since context may overflow next).
    expect(
      bridge.handle({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false, errorMessage: "Compaction failed: boom" }),
    ).toEqual([{ kind: "engine_status", status: { busy: false } }]);
    const errs = recentAppErrors();
    expect(errs.some((e) => e.domain === "pi-engine" && e.severity === "error" && e.message.includes("Compaction failed"))).toBe(true);
    // Manual compaction failure is not reported: HTTP error path already shows a toast (runner PI_COMPACT_ERROR_TEXT);
    // reporting again would show duplicate toasts.
    clearAppErrors();
    bridge.handle({ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false, errorMessage: "Compaction failed: Nothing to compact (session too small)" });
    expect(recentAppErrors().filter((e) => e.domain === "pi-engine")).toHaveLength(0);
    // Success (with result) and abort (errorMessage undefined) are not reported.
    bridge.handle({ type: "compaction_end", reason: "manual", result: { summary: "s", firstKeptEntryId: "e", tokensBefore: 1, estimatedTokensAfter: 1, usage: undefined, details: undefined } as never, aborted: false, willRetry: false });
    bridge.handle({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false });
    expect(recentAppErrors().filter((e) => e.domain === "pi-engine")).toHaveLength(0);
  });

  test("mapPiUsage/mapPiToolContent semantics", () => {
    expect(mapPiUsage(usage({ input: 10, output: 5, cacheRead: 3, cacheWrite: 2, totalTokens: 0 })))
      .toEqual({ promptTokens: 15, completionTokens: 5, totalTokens: 20, cachedTokens: 3 });
    expect(mapPiToolContent([
      { type: "text", text: "t" },
      { type: "image", data: "QUJD", mimeType: "image/png" },
    ])).toEqual([
      { type: "text", text: "t" },
      { type: "image", url: "data:image/png;base64,QUJD" },
    ]);
  });
});

// ----- 2) Replay: event samples -> bridge -> shared applier -> real part sequence -----

function generationTarget(): { conversation: Conversation; node: MessageNode; msg: Message } {
  const msg = message("ASSISTANT", [], "test-model");
  msg.parts = [{ type: "loading", label: "Generating response" }]; // same placeholder as setMessageLoading
  const node: MessageNode = { id: "node-1", messages: [msg], selectIndex: 0 };
  const conversation: Conversation = {
    id: "conv-1",
    assistantId: "a-1",
    systemPrompt: null,
    title: "",
    messages: [node],
    chatSuggestions: [],
    isPinned: false,
    createAt: 0,
    updateAt: 0,
  };
  return { conversation, node, msg };
}

function replay(events: AgentSessionEvent[]): Message {
  const { conversation, node, msg } = generationTarget();
  const bridge = createPiEventBridge();
  const apply = createGenerationEventApplier({ conversation, node, message: msg });
  for (const event of events) {
    for (const generationEvent of bridge.handle(event)) apply(generationEvent);
  }
  return msg;
}

describe("pi event bridge: replay (production applier)", () => {
  test("thinking -> tool call -> execution -> next turn text: expects [reasoning (closed), tool (with output), text]", () => {
    const call = toolCall("call-a", "read", {});
    const turn1 = assistantMessage([{ type: "thinking", thinking: "" }, call], { stopReason: "pending" });
    const turn2 = assistantMessage([{ type: "text", text: "" }], { stopReason: "pending" });
    const msg = replay([
      { type: "agent_start" },
      { type: "turn_start" },
      update(turn1, { type: "thinking_delta", contentIndex: 0, delta: "read file first", partial: turn1 }),
      update(turn1, { type: "toolcall_start", contentIndex: 1, partial: turn1 }),
      update(turn1, {
        type: "toolcall_end",
        contentIndex: 1,
        toolCall: toolCall("call-a", "read", { path: "a.txt" }),
        partial: turn1,
      }),
      {
        type: "message_end",
        message: assistantMessage([{ type: "thinking", thinking: "read file first" }, toolCall("call-a", "read", { path: "a.txt" })], {
          usage: usage({ input: 10, output: 4, totalTokens: 14 }),
          stopReason: "toolUse",
        }),
      },
      { type: "tool_execution_start", toolCallId: "call-a", toolName: "read", args: { path: "a.txt" } },
      {
        type: "tool_execution_end",
        toolCallId: "call-a",
        toolName: "read",
        result: { content: [{ type: "text", text: "file content" }], details: undefined },
        isError: false,
      },
      { type: "turn_start" },
      update(turn2, { type: "text_delta", contentIndex: 0, delta: "Result:", partial: turn2 }),
      update(turn2, { type: "text_delta", contentIndex: 0, delta: "OK", partial: turn2 }),
      {
        type: "message_end",
        message: assistantMessage([{ type: "text", text: "Result:OK" }], {
          usage: usage({ input: 20, output: 6, totalTokens: 26 }),
        }),
      },
      { type: "agent_end", messages: [], willRetry: false },
    ]);

    expect(msg.parts.map((part) => part.type)).toEqual(["reasoning", "tool", "text"]);
    const [reasoning, tool, text] = msg.parts as [
      Extract<Message["parts"][number], { type: "reasoning" }>,
      ToolPart,
      Extract<Message["parts"][number], { type: "text" }>,
    ];
    expect(reasoning.reasoning).toBe("read file first");
    expect(reasoning.finishedAt).toBeTruthy(); // tool card closes reasoning (finishReasoningParts)
    expect(tool.toolCallId).toBe("call-a");
    expect(tool.toolName).toBe("read");
    expect(tool.input).toBe('{"path":"a.txt"}');
    expect(tool.output).toEqual([{ type: "text", text: "file content" }]);
    expect(tool.approvalState).toEqual({ type: "auto" });
    expect(text.text).toBe("Result:OK");
    // loading placeholder stripped by first real content
    expect(msg.parts.some((part) => part.type === "loading")).toBe(false);
    // usage merged via mergeTokenUsage (later non-zero overwrites); P5: applier fills
    // contextLimit denominator (models.dev cache unloaded in tests -> null)
    expect(msg.usage).toEqual({ promptTokens: 20, completionTokens: 6, totalTokens: 26, cachedTokens: 0, contextLimit: null });
    // P7 fidelity annotations: block structures of both engine messages recorded in order
    expect(msg.annotations).toEqual([
      {
        type: "pi-fidelity",
        v: 1,
        api: "openai-completions",
        provider: "test-provider",
        model: "test-model",
        messages: [
          [
            { type: "thinking", len: 15 },
            { type: "toolCall", toolCallId: "call-a" },
          ],
          [{ type: "text", len: 9 }],
        ],
      },
    ]);
  });

  test("bash incremental output: single text item grows monotonically (SSE text_delta fast path), replaced on end", () => {
    const events: AgentSessionEvent[] = [
      { type: "tool_execution_start", toolCallId: "call-b", toolName: "bash", args: { command: "ls" } },
      { type: "bash_execution_update", id: "call-b", delta: "a.txt\n" },
      { type: "bash_execution_update", id: "call-b", delta: "b.txt\n" },
      {
        type: "tool_execution_end",
        toolCallId: "call-b",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a.txt\nb.txt\n(exit 0)" }], details: undefined },
        isError: false,
      },
    ];
    const msg = replay(events);
    const tool = msg.parts.find((part) => part.type === "tool") as ToolPart;
    expect(tool.output).toEqual([{ type: "text", text: "a.txt\nb.txt\n(exit 0)" }]);
  });

  test("plain text reply: single text part, no reasoning/tool leftovers", () => {
    const partial = assistantMessage([{ type: "text", text: "" }], { stopReason: "pending" });
    const msg = replay([
      update(partial, { type: "text_delta", contentIndex: 0, delta: "Hello", partial }),
      update(partial, { type: "text_delta", contentIndex: 0, delta: "!", partial }),
      { type: "message_end", message: assistantMessage([{ type: "text", text: "Hello!" }]) },
    ]);
    expect(msg.parts).toHaveLength(1);
    expect(msg.parts[0]).toMatchObject({ type: "text", text: "Hello!" });
  });
});

// Compile-time dictionary completeness: ensures GenerationEvent kinds are reviewed
// when GenerationEvent is extended (always true at runtime).
const _generationKinds: GenerationEvent["kind"][] = [
  "text_delta", "reasoning_delta", "image_delta", "tool_call_created", "tool_input_delta",
  "tool_approval_updated", "tool_result", "usage", "engine_status", "engine_fidelity",
  "finished", "error", "abort",
];
void _generationKinds;
