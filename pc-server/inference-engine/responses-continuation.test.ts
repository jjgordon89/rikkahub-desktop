// Regression tests for streaming tool continuation replay:
// - Sparse toolCalls arrays must be compacted before encodeNextTurn (holes serialize as null -> 400).
// - Responses function_call has item.id (fc_...) and item.call_id (call_...); argument deltas
//   only carry item_id and must not overwrite call_id.
import { describe, expect, mock, test } from "bun:test";

import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

mock.module("../api/logs", () => ({ ...actualLogs, addLog: () => {} }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { fetchOpenAiTextStreaming, responseApiToolCallItems, responseEventToDelta } = await import("./providers");

function sse(frames: string[]): Response {
  return new Response(frames.map((frame) => `data: ${frame}\n\n`).join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Responses API tool continuation (sparse array & dual-id regressions)", () => {
  test("sparse hole from reasoning slot must not enter continuation input; call_id pairs with output", async () => {
    const captured: Array<Record<string, any>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: any) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")));
      if (captured.length === 1) {
        // Turn 1: reasoning occupies output_index 0, function_call is at index 1.
        return sse([
          JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 1,
            item: { type: "function_call", call_id: "call_a", name: "lookup", arguments: '{"q":1}' },
          }),
          "[DONE]",
        ]);
      }
      return sse([JSON.stringify({ type: "response.output_text.delta", delta: "done" }), "[DONE]"]);
    }) as never;
    try {
      const hooks = {
        conversation: { id: "c1", title: "t" },
        node: { id: "n1" },
        message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
        sink: () => {},
        executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
      } as never;
      const text = await fetchOpenAiTextStreaming(
        "https://ark.example/api/plan/v3/responses",
        { "Content-Type": "application/json" },
        { model: "glm-5-3-flash", stream: true, input: [{ role: "user", content: "hi" }] },
        { id: "p1", name: "Volcengine", type: "openai" } as never,
        { id: "a1", mcpServers: [] } as never,
        hooks,
      );
      expect(text).toBe("done");
      expect(captured.length).toBe(2);
      const input = captured[1].input as unknown[];
      // Regression: sparse holes serialize as null items; none allowed.
      expect(input.some((item) => item == null)).toBe(false);
      const functionCall = input.find((item: any) => item?.type === "function_call") as Record<string, unknown>;
      const functionOutput = input.find((item: any) => item?.type === "function_call_output") as Record<string, unknown>;
      expect(functionCall).toMatchObject({ call_id: "call_a", name: "lookup", arguments: '{"q":1}' });
      expect(functionOutput?.call_id).toBe("call_a");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("responseApiToolCallItems: dense array -> standard function_call replay items", () => {
    expect(responseApiToolCallItems([{ id: "c1", name: "t", arguments: "{}" }])).toEqual([
      { type: "function_call", call_id: "c1", name: "t", arguments: "{}" },
    ]);
  });

  // ── Dual-id regression: function_call item.id vs item.call_id ────────────────
  // arguments.delta/done only carry item_id (fc_...); must not overwrite call_id (call_...).
  describe("function_call dual-id must not collide", () => {
    test("responseEventToDelta: added uses call_id; argument frames must not use item_id as call_id", () => {
      const added = responseEventToDelta({
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "" },
      }) as { tool_calls: Array<{ id: string }> };
      expect(added.tool_calls[0]!.id).toBe("call_1");

      for (const frame of [
        { type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: "{}" },
        { type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", arguments: "{}" },
      ]) {
        const delta = responseEventToDelta(frame) as { tool_calls: Array<{ id: string }> };
        // Empty string means no call_id in this frame; mergeToolCallDeltas preserves existing call_id.
        expect(delta.tool_calls[0]!.id).toBe("");
      }
    });

    test("end-to-end: dual-id produces a single card with full arguments", async () => {
      const captured: Array<Record<string, any>> = [];
      const created: Array<Record<string, unknown>> = [];
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: unknown, init: any) => {
        captured.push(JSON.parse(String(init?.body ?? "{}")));
        if (captured.length === 1) {
          return sse([
            JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } }),
            JSON.stringify({
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "" },
            }),
            // Argument frames only carry item_id (per spec, no call_id).
            JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 1, item_id: "fc_1", delta: '{"q":' }),
            JSON.stringify({ type: "response.function_call_arguments.done", output_index: 1, item_id: "fc_1", arguments: '{"q":1}' }),
            "[DONE]",
          ]);
        }
        return sse([JSON.stringify({ type: "response.output_text.delta", delta: "done" }), "[DONE]"]);
      }) as never;
      try {
        const hooks = {
          conversation: { id: "c4", title: "t" },
          node: { id: "n1" },
          message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
          sink: (event: Record<string, unknown>) => {
            if (event.kind === "tool_call_created") created.push(event);
          },
          executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
        } as never;
        await fetchOpenAiTextStreaming(
          "https://ark.cn-beijing.volces.com/api/plan/v3/responses",
          { "Content-Type": "application/json" },
          { model: "deepseek-v4-flash", stream: true, input: [{ role: "user", content: "hi" }] },
          { id: "p1", name: "Volcengine", type: "openai" } as never,
          { id: "a1", mcpServers: [] } as never,
          hooks,
        );
        // Single call produces one card (not two).
        expect([...new Set(created.map((event) => event.toolCallId))]).toEqual(["call_1"]);
        const input = captured[1].input as Array<Record<string, any>>;
        const calls = input.filter((item) => item?.type === "function_call");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ call_id: "call_1", arguments: '{"q":1}' });
        // No empty arguments allowed in continuation payload.
        expect(calls.every((call) => String(call.arguments ?? "").trim().length > 0)).toBe(true);
      } finally {
        globalThis.fetch = realFetch;
      }
    });
  });

  test("arguments.done missing id preserves existing call_id; missing all ids falls back to non-empty", async () => {
    const captured: Array<Record<string, any>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: any) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")));
      if (captured.length === 1) {
        return sse([
          // Tool A: added has call_id, done has no id.
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: { type: "function_call", call_id: "call_real", name: "lookup", arguments: "" },
          }),
          JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, arguments: '{"q":1}' }),
          // Tool B: no id in any frame — normalization must synthesize a non-empty id.
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 1,
            item: { type: "function_call", name: "lookup2", arguments: "" },
          }),
          JSON.stringify({ type: "response.function_call_arguments.done", output_index: 1, arguments: '{"q":2}' }),
          "[DONE]",
        ]);
      }
      return sse([JSON.stringify({ type: "response.output_text.delta", delta: "done" }), "[DONE]"]);
    }) as never;
    try {
      const hooks = {
        conversation: { id: "c3", title: "t" },
        node: { id: "n1" },
        message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
        sink: () => {},
        executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
      } as never;
      const text = await fetchOpenAiTextStreaming(
        "https://ark.example/api/plan/v3/responses",
        { "Content-Type": "application/json" },
        { model: "glm-5-3-flash", stream: true, input: [{ role: "user", content: "hi" }] },
        { id: "p1", name: "Volcengine", type: "openai" } as never,
        { id: "a1", mcpServers: [] } as never,
        hooks,
      );
      expect(text).toBe("done");
      const input = captured[1].input as Array<Record<string, any>>;
      const calls = input.filter((item) => item?.type === "function_call");
      const outputs = input.filter((item) => item?.type === "function_call_output");
      expect(calls).toHaveLength(2);
      expect(outputs).toHaveLength(2);
      // Tool A: empty id in done frame does not overwrite call_id.
      expect(calls[0].call_id).toBe("call_real");
      // Tool B: synthesized id is non-empty and matches between call and output.
      expect(String(calls[1].call_id).length).toBeGreaterThan(0);
      expect(outputs.map((item) => item.call_id)).toEqual(calls.map((item) => item.call_id));
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("chat-completions continuation: sparse index holes must not enter tool_calls", async () => {
    const captured: Array<Record<string, any>> = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init: any) => {
      captured.push(JSON.parse(String(init?.body ?? "{}")));
      if (captured.length === 1) {
        // Non-compliant upstream starts tool index at 1, leaving index 0 empty.
        return sse([
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "lookup", arguments: "{}" } }] } }],
          }),
          "[DONE]",
        ]);
      }
      return sse([JSON.stringify({ choices: [{ delta: { content: "done" } }] }), "[DONE]"]);
    }) as never;
    try {
      const hooks = {
        conversation: { id: "c2", title: "t" },
        node: { id: "n1" },
        message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
        sink: () => {},
        executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
      } as never;
      const text = await fetchOpenAiTextStreaming(
        "https://relay.example/v1/chat/completions",
        { "Content-Type": "application/json" },
        { model: "any-model", stream: true, messages: [{ role: "user", content: "hi" }] },
        { id: "p2", name: "Relay", type: "openai" } as never,
        { id: "a1", mcpServers: [] } as never,
        hooks,
      );
      expect(text).toBe("done");
      const assistantTurn = (captured[1].messages as Array<Record<string, any>>).find((m) => m.role === "assistant" && m.tool_calls);
      const toolCalls = assistantTurn?.tool_calls as unknown[];
      expect(toolCalls.some((call) => call == null)).toBe(false);
      expect(toolCalls).toHaveLength(1);
      expect((toolCalls[0] as Record<string, any>).id).toBe("call_b");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
