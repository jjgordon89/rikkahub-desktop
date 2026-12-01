// Claude streaming tool-loop end-to-end unit tests: mocks global fetch for Anthropic SSE,
// verifying thinking signature replay, tool_result encoding, tool dispatch, and final text.
import { afterAll, describe, expect, mock, test } from "bun:test";

// Spread real module and override only target exports (bun mock.module persists across files).
import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

mock.module("../api/logs", () => ({ ...actualLogs, addLog: () => {} }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { streamClaudeChatWithTools } = await import("./providers");

const assistant = { id: "a1", mcpServers: [] } as never;
const providerItem = { id: "p1", name: "Claude Test" } as never;

function sse(events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");
}

const toolRoundStream = sse([
  ["message_start", { message: { usage: { input_tokens: 10 } } }],
  ["content_block_start", { index: 0, content_block: { type: "thinking", thinking: "" } }],
  ["content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Thinking..." } }],
  ["content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "sig123" } }],
  ["content_block_stop", { index: 0 }],
  ["content_block_start", { index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "do_it" } }],
  ["content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"a":1}' } }],
  ["content_block_stop", { index: 1 }],
  ["message_delta", { delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } }],
  ["message_stop", {}],
]);

const finalRoundStream = sse([
  ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done" } }],
  ["content_block_stop", { index: 0 }],
  ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
  ["message_stop", {}],
]);

const realFetch = globalThis.fetch;
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe("streamClaudeChatWithTools", () => {
  test("tool turn -> tool_result replay (preserves thinking signature) -> final text", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const streams = [toolRoundStream, finalRoundStream];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      requestBodies.push(JSON.parse(String(init.body)));
      return new Response(streams.shift() ?? "", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const events: Array<Record<string, unknown>> = [];
    const executed: Array<{ name: string; args: string }> = [];
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: (event: Record<string, unknown>) => events.push(event),
      executeTool: async (call: { function: { name: string; arguments: string } }) => {
        executed.push({ name: call.function.name, args: call.function.arguments });
        return { output: [{ type: "text", text: "Tool output" }] };
      },
    } as never;

    const out = await streamClaudeChatWithTools(
      "https://api.test/v1/messages",
      { "x-api-key": "k" },
      { model: "claude-test", messages: [{ role: "user", content: "hi" }] },
      providerItem,
      assistant,
      undefined,
      hooks,
    );

    expect(out).toBe("Done");
    expect(executed).toEqual([{ name: "do_it", args: '{"a":1}' }]);

    // Turn 2 request body: assistant replay (thinking+signature & tool_use) + user tool_result
    expect(requestBodies).toHaveLength(2);
    const secondMessages = requestBodies[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(secondMessages).toHaveLength(3);
    const assistantReplay = secondMessages[1]!;
    expect(assistantReplay.role).toBe("assistant");
    const replayBlocks = assistantReplay.content as Array<Record<string, unknown>>;
    // Current behavior: thinking_delta accumulates into thinkingOut without mutating the block;
    // replayed thinking is the content_block_start snapshot (usually empty); signature is what Anthropic validates.
    expect(replayBlocks.find((b) => b.type === "thinking")).toEqual({ type: "thinking", thinking: "", signature: "sig123" });
    const toolUseReplay = replayBlocks.find((b) => b.type === "tool_use")!;
    expect(toolUseReplay.id).toBe("toolu_1");
    expect(toolUseReplay.name).toBe("do_it");
    const toolResultTurn = secondMessages[2]!;
    expect(toolResultTurn.role).toBe("user");
    const resultBlocks = toolResultTurn.content as Array<Record<string, unknown>>;
    expect(resultBlocks[0]!.type).toBe("tool_result");
    expect(resultBlocks[0]!.tool_use_id).toBe("toolu_1");

    // sink event chain: thinking delta, tool card creation, input delta, tool result, usage, final text
    expect(events.some((e) => e.kind === "reasoning_delta" && e.text === "Thinking...")).toBe(true);
    expect(events.some((e) => e.kind === "tool_call_created" && e.toolCallId === "toolu_1")).toBe(true);
    expect(events.some((e) => e.kind === "tool_result" && e.toolCallId === "toolu_1")).toBe(true);
    expect(events.some((e) => e.kind === "usage")).toBe(true);
    expect(events.some((e) => e.kind === "text_delta" && e.text === "Done")).toBe(true);
  });

  test("single turn without tools returns text directly", async () => {
    globalThis.fetch = (async () => new Response(finalRoundStream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as unknown as typeof fetch;
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async () => ({ output: [] }),
    } as never;
    const out = await streamClaudeChatWithTools(
      "https://api.test/v1/messages",
      {},
      { model: "m", messages: [] },
      providerItem,
      assistant,
      undefined,
      hooks,
    );
    expect(out).toBe("Done");
  });

  // Audit 3-1 regression: in-stream error events (overloaded/rate_limit) must reject instead of
  // being swallowed as malformed SSE fragments.
  test("in-stream error event rejects instead of being swallowed by catch", async () => {
    const errorStream = sse([
      ["message_start", { message: { usage: { input_tokens: 4 } } }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "Start" } }],
      ["error", { error: { type: "overloaded_error", message: "Overloaded" } }],
    ]);
    globalThis.fetch = (async () => new Response(errorStream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })) as unknown as typeof fetch;
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
      executeTool: async () => ({ output: [] }),
    } as never;
    await expect(
      streamClaudeChatWithTools("https://api.test/v1/messages", {}, { model: "m", messages: [] }, providerItem, assistant, undefined, hooks),
    ).rejects.toThrow("Overloaded");
  });
});

// Topic 9: streamOutput=false -> non-streaming JSON (matches Android GenerationHandler).
describe("streamClaudeChatWithTools non-streaming mode", () => {
  const nsAssistant = { id: "a1", mcpServers: [], streamOutput: false } as never;
  const toolRoundJson = JSON.stringify({
    content: [
      { type: "thinking", thinking: "Thinking...", signature: "sig123" },
      { type: "tool_use", id: "toolu_1", name: "do_it", input: { a: 1 } },
    ],
    stop_reason: "tool_use",
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const finalRoundJson = JSON.stringify({
    content: [{ type: "text", text: "Done" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 12, output_tokens: 3 },
  });

  test("both turns use stream:false; parses thinking/tool/text from JSON; preserves signature on replay", async () => {
    const requests: Array<{ body: Record<string, unknown>; accept: string | undefined }> = [];
    const payloads = [toolRoundJson, finalRoundJson];
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      requests.push({ body: JSON.parse(String(init.body)), accept: headers.Accept });
      return new Response(payloads.shift() ?? "{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    const events: Array<Record<string, unknown>> = [];
    const executed: Array<{ name: string; args: string }> = [];
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: (event: Record<string, unknown>) => events.push(event),
      executeTool: async (call: { function: { name: string; arguments: string } }) => {
        executed.push({ name: call.function.name, args: call.function.arguments });
        return { output: [{ type: "text", text: "Tool output" }] };
      },
    } as never;

    const out = await streamClaudeChatWithTools(
      "https://api.test/v1/messages",
      { "x-api-key": "k" },
      { model: "claude-test", messages: [{ role: "user", content: "hi" }] },
      providerItem,
      nsAssistant,
      undefined,
      hooks,
    );

    expect(out).toBe("Done");
    expect(executed).toEqual([{ name: "do_it", args: JSON.stringify({ a: 1 }) }]);
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.body.stream === false)).toBe(true);
    expect(requests.every((r) => r.accept !== "text/event-stream")).toBe(true);

    // Replay: non-streaming returns raw content blocks, preserving full thinking text and signature
    const secondMessages = requests[1]!.body.messages as Array<{ role: string; content: unknown }>;
    const replayBlocks = secondMessages[1]!.content as Array<Record<string, unknown>>;
    expect(replayBlocks.find((b) => b.type === "thinking")).toEqual({ type: "thinking", thinking: "Thinking...", signature: "sig123" });
    expect(replayBlocks.find((b) => b.type === "tool_use")!.id).toBe("toolu_1");

    expect(events.some((e) => e.kind === "reasoning_delta" && e.text === "Thinking...")).toBe(true);
    expect(events.some((e) => e.kind === "tool_call_created" && e.toolCallId === "toolu_1")).toBe(true);
    expect(events.some((e) => e.kind === "usage")).toBe(true);
    expect(events.some((e) => e.kind === "text_delta" && e.text === "Done")).toBe(true);
  });
});

// Regression for Kimi TPS≈0: in Anthropic SSE, message_start.usage.output_tokens is an initial
// placeholder (usually 1), while the final count comes from message_delta. Compatible endpoints that
// omit usage in message_delta must leave completionTokens at 0 so ensureUsage can estimate it.
describe("readClaudeStreamingRound: ignores output_tokens in message_start", () => {
  async function runRound(events: Array<[string, unknown]>) {
    const { readClaudeStreamingRound } = await import("./providers");
    const hooks = {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: () => {},
    } as never;
    const response = new Response(sse(events), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    return readClaudeStreamingRound(response, hooks, assistant);
  }

  test("compatible endpoint (no usage in message_delta): keeps completion at 0 for estimation; still records input", async () => {
    const round = await runRound([
      ["message_start", { message: { usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 1 } } }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "Response body" } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: "end_turn" } }],
      ["message_stop", {}],
    ]);
    const usage = round.usage as Record<string, number>;
    expect(usage.completionTokens).toBe(0);
    expect(usage.promptTokens).toBe(120);
    expect(usage.cachedTokens).toBe(20);
  });

  test("official endpoint regression: message_delta final output_tokens applies normally", async () => {
    const round = await runRound([
      ["message_start", { message: { usage: { input_tokens: 10, output_tokens: 1 } } }],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text: "hi" } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 520 } }],
      ["message_stop", {}],
    ]);
    expect((round.usage as Record<string, number>).completionTokens).toBe(520);
  });
});
