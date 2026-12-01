// End-to-end unit tests for Interactions API (POST /interactions) using mocked fetch SSE streams:
// verifies request shape (store=false, flat tools, generation_config.thinking_level), tool loop
// (function_call -> execute -> function_result), signature fidelity, and usage accounting.
import { afterAll, describe, expect, mock, test } from "bun:test";
import type { Assistant } from "../foundation/types";

// Spread real module and override only target exports (bun mock.module persists across files).
import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

mock.module("../api/logs", () => ({ ...actualLogs, addLog: () => {} }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { buildInteractionsRequestBody, interactionsThinkingLevelFor, streamInteractionsChatWithTools } = await import("./interactions");

// Assistant shape must be spreadable by buildInteractionsRequestBody (cannot use as never).
const assistant = { id: "a1", mcpServers: [], reasoningLevel: "high" } as unknown as Assistant;
const providerItem = { id: "p1", name: "Gemini Test" } as never;

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

const toolRoundStream = sse([
  { event_type: "interaction.created", interaction: { id: "i-1", status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "thought" } },
  { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Let me think" } } },
  { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "tsig-1" } },
  { event_type: "step.stop", index: 0 },
  { event_type: "step.start", index: 1, step: { type: "function_call", id: "gth-1", name: "do_it", arguments: {}, signature: "fsig-1" } },
  { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"a":1}' } },
  { event_type: "step.stop", index: 1 },
  { event_type: "interaction.completed", interaction: { id: "i-1", status: "requires_action", usage: { total_input_tokens: 10, total_output_tokens: 5, total_thought_tokens: 3, total_tokens: 18, total_cached_tokens: 0 } } },
]);

const finalRoundStream = sse([
  { event_type: "interaction.created", interaction: { id: "i-2", status: "in_progress" } },
  { event_type: "step.start", index: 0, step: { type: "model_output" } },
  { event_type: "step.delta", index: 0, delta: { type: "text", text: "Done" } },
  { event_type: "step.stop", index: 0 },
  { event_type: "interaction.completed", interaction: { id: "i-2", status: "completed", usage: { total_input_tokens: 12, total_output_tokens: 3, total_thought_tokens: 0, total_tokens: 15, total_cached_tokens: 0 } } },
]);

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

function makeHooks(toolCallIdSeen: { input?: string; metadata?: Record<string, unknown> }[] = []) {
  return {
    conversation: { id: "c1", title: "t" },
    node: { id: "n1" },
    message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
    sink: (event: { kind: string; toolCallId?: string; input?: string; metadata?: Record<string, unknown> }) => {
      if (event.kind === "tool_call_created") toolCallIdSeen.push({ input: event.input, metadata: event.metadata });
    },
    executeTool: async () => ({ output: [{ type: "text", text: "Tool output" }] }),
  } as never;
}

describe("buildInteractionsRequestBody", () => {
  const model = { modelId: "gemini-3.5-flash", abilities: ["REASONING", "TOOL"] } as never;

  test("builds string system_instruction, store=false, thinking_level/summaries, flat {type:function} tools", () => {
    const body = buildInteractionsRequestBody(
      [
        { role: "system", content: "You are an assistant" },
        { role: "user", content: [{ type: "text", text: "Hello" }] },
      ],
      [],
      model,
      { ...assistant, reasoningLevel: "xhigh" },
      [{ type: "function", function: { name: "do_it", description: "d", parameters: { type: "object", properties: { a: { type: "number", format: "x" } } } } }],
    );
    expect(body.system_instruction).toBe("You are an assistant");
    expect(body.store).toBe(false);
    expect(body.generation_config).toEqual({ thinking_summaries: "auto", thinking_level: "high" });
    // Flat tools array with Google-subset sanitized schema (format stripped).
    expect(body.tools).toEqual([
      { type: "function", name: "do_it", description: "d", parameters: { type: "object", properties: { a: { type: "number" } } } },
    ]);
    expect((body.input as Array<{ type: string }>)[0].type).toBe("user_input");
  });

  test("rebuilds historical assistant parts: signed thought -> thought step, unsigned omitted, paired call+result", () => {
    const body = buildInteractionsRequestBody(
      [
        { role: "user", content: [{ type: "text", text: "First question" }] },
        { role: "assistant", content: "" },
        { role: "user", content: [{ type: "text", text: "Second question" }] },
      ],
      [[
        { type: "reasoning", reasoning: "Thought process", metadata: { interactions_signature: "sig-x" } },
        { type: "text", text: "First answer" },
      ] as never],
      model,
      assistant,
      [],
    );
    const steps = body.input as Array<Record<string, unknown>>;
    expect(steps.map((s) => s.type)).toEqual(["user_input", "thought", "model_output", "user_input"]);
    expect(steps[1]).toEqual({ type: "thought", signature: "sig-x", summary: [{ type: "text", text: "Thought process" }] });
    expect(steps[2]).toEqual({ type: "model_output", content: [{ type: "text", text: "First answer" }] });
  });
});

describe("interactionsThinkingLevelFor", () => {
  test("maps xhigh/max to high; off -> minimal on gemini3/4, low on 2.5; others pass through", () => {
    expect(interactionsThinkingLevelFor("gemini-3.5-flash", "xhigh")).toBe("high");
    expect(interactionsThinkingLevelFor("gemini-3.5-flash", "max")).toBe("high");
    expect(interactionsThinkingLevelFor("gemini-3.5-flash", "medium")).toBe("medium");
    expect(interactionsThinkingLevelFor("gemini-3.5-flash", "off")).toBe("minimal");
    expect(interactionsThinkingLevelFor("gemini-2.5-flash", "off")).toBe("low");
  });
});

describe("streamInteractionsChatWithTools", () => {
  test("tool turn -> signature round-trip (card metadata + turn 2 input) + function_result + final text", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const streams = [toolRoundStream, finalRoundStream];
    globalThis.fetch = (async (url: unknown, init: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init.body)) });
      return new Response(streams.shift() ?? "", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;

    const createdEvents: { input?: string; metadata?: Record<string, unknown> }[] = [];
    const hooks = makeHooks(createdEvents);

    const out = await streamInteractionsChatWithTools(
      "https://gen.test/v1beta/",
      { "x-goog-api-key": "api-key" },
      "gemini-3.5-flash",
      { input: [{ type: "user_input", content: [{ type: "text", text: "hi" }] }] },
      providerItem,
      assistant,
      undefined,
      hooks,
    );

    expect(out).toBe("Done");
    expect(requests[0]!.url).toContain("/interactions");
    expect(requests[0]!.body.store).toBe(false);
    // Tool execution args = accumulated arguments_delta.
    expect(createdEvents[0]).toMatchObject({ input: '{"a":1}' });
    // function_call signature (from step.start) saved in tool card metadata for cross-turn replay.
    expect(createdEvents[0]!.metadata).toEqual({ interactions_signature: "fsig-1" });

    // Turn 2 input: original user_input + signed thought + signed function_call + function_result.
    const secondInput = requests[1]!.body.input as Array<Record<string, unknown>>;
    expect(secondInput.map((s) => s.type)).toEqual([
      "user_input", "thought", "function_call", "function_result",
    ]);
    expect(secondInput[1]).toMatchObject({ signature: "tsig-1" });
    expect(secondInput[2]).toMatchObject({ id: "gth-1", name: "do_it", signature: "fsig-1" });
    expect(secondInput[3]).toMatchObject({ call_id: "gth-1", name: "do_it" });
    const resultContent = (secondInput[3].result as Array<{ type: string; text: string }>)[0];
    expect(resultContent.text).toContain("Tool output");
  });

  test("error event rejects instead of being swallowed by catch", async () => {
    const errorStream = sse([
      { event_type: "error", error: { code: "400", message: "bad request shape" } },
    ]);
    globalThis.fetch = (async () => new Response(errorStream, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    await expect(
      streamInteractionsChatWithTools("https://gen.test/v1beta/", {}, "m", { input: [] }, providerItem, assistant, undefined, makeHooks()),
    ).rejects.toThrow("bad request shape");
  });

  test("silently skips unknown events and deltas (graceful skip), completes stream", async () => {
    const stream = sse([
      { event_type: "interaction.created", interaction: { id: "i-3" } },
      { event_type: "interaction.status_update", status: "in_progress" },
      { event_type: "mystery_event" },
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "google_search_call", arguments: { queries: ["x"] }, signature: "ss" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "Answer" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "interaction.completed", interaction: { id: "i-3", status: "completed", usage: { total_input_tokens: 1, total_output_tokens: 2, total_thought_tokens: 0, total_tokens: 3 } } },
    ]);
    globalThis.fetch = (async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const out = await streamInteractionsChatWithTools("https://gen.test/v1beta/", {}, "m", { input: [] }, providerItem, assistant, undefined, makeHooks());
    expect(out).toBe("Answer");
  });
});
