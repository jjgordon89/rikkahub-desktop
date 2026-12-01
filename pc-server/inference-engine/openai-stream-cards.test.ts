// Unit tests for immediate tool-card creation in OpenAI streaming (delta vs snapshot mode).
import { describe, expect, mock, test } from "bun:test";

// Spread real module to override only target exports (bun mock.module persists across files).
import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

mock.module("../api/logs", () => ({ ...actualLogs, addLog: () => {} }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { applyOpenAiDelta } = await import("./providers");

const assistant = { id: "a1", mcpServers: [] } as never;

function hooksFixture() {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    hooks: {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: (event: Record<string, unknown>) => events.push(event),
    } as never,
  };
}

describe("OpenAI streaming immediate tool cards", () => {
  test("delta mode: emits tool_call_created on first id+name, then cumulative tool_input_delta", () => {
    const { hooks, events } = hooksFixture();
    const toolCalls: unknown[] = [];

    // First chunk: id + name + initial arguments
    applyOpenAiDelta(
      { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":' } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );
    // Subsequent chunks: argument deltas only (no name)
    applyOpenAiDelta(
      { tool_calls: [{ index: 0, function: { arguments: '"a.txt","content":"' } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );
    applyOpenAiDelta(
      { tool_calls: [{ index: 0, function: { arguments: '……"}' } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );

    const created = events.filter((e) => e.kind === "tool_call_created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ toolCallId: "call_1", toolName: "write_file", input: '{"path":' });

    const inputDeltas = events.filter((e) => e.kind === "tool_input_delta");
    expect(inputDeltas).toHaveLength(2);
    // tool_input_delta carries cumulative arguments
    expect(inputDeltas[1]).toMatchObject({ toolCallId: "call_1", input: '{"path":"a.txt","content":"……"}' });
  });

  test("delta mode: parallel tool calls each emit tool_call_created once", () => {
    const { hooks, events } = hooksFixture();
    const toolCalls: unknown[] = [];

    applyOpenAiDelta(
      {
        tool_calls: [
          { index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "{}" } },
          { index: 1, id: "call_b", type: "function", function: { name: "list_dir", arguments: "{}" } },
        ],
      },
      {},
      hooks,
      toolCalls,
      assistant,
    );
    applyOpenAiDelta(
      { tool_calls: [{ index: 0, function: { arguments: "" } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );

    const created = events.filter((e) => e.kind === "tool_call_created");
    expect(created.map((e) => e.toolCallId)).toEqual(["call_a", "call_b"]);
  });

  test("snapshot mode does not emit stream card events", () => {
    const { hooks, events } = hooksFixture();
    const toolCalls: unknown[] = [];

    applyOpenAiDelta(
      { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "do_it", arguments: "{}" } }] },
      { choices: [{ message: { content: "" } }] }, // isSnapshot
      hooks,
      toolCalls,
      assistant,
    );

    expect(events.filter((e) => e.kind === "tool_call_created")).toHaveLength(0);
    expect(events.filter((e) => e.kind === "tool_input_delta")).toHaveLength(0);
  });

  test("waits for name before emitting tool_call_created", () => {
    const { hooks, events } = hooksFixture();
    const toolCalls: unknown[] = [];

    // Some relays omit name in the first chunk
    applyOpenAiDelta(
      { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "", arguments: "" } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );
    expect(events.filter((e) => e.kind === "tool_call_created")).toHaveLength(0);

    applyOpenAiDelta(
      { tool_calls: [{ index: 0, function: { name: "do_it", arguments: "{}" } }] },
      {},
      hooks,
      toolCalls,
      assistant,
    );
    const created = events.filter((e) => e.kind === "tool_call_created");
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ toolCallId: "call_1", toolName: "do_it" });
  });
});
