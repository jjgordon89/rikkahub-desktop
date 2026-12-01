// tool-loop skeleton unit tests (P1-5 Batch A + Batch 3 R3-4): turn progression / tool dispatch / pending bail / step limit /
// non-stream fallback / text accumulation / card creation / abort checks (after stream + before tool exec, unified across all 3 providers).
// mock.module isolates addLog (state+disk) and touchStream (SSE) side effects.
// Note: bun's mock.module is global and persists across test files; spread the real module and only override target
// exports, otherwise later imports like app-config/defaults fail due to missing defaultRequestStats.
import { describe, expect, mock, test } from "bun:test";

import * as actualLogs from "../api/logs";
import * as actualSse from "../api/sse";

const logged: unknown[] = [];
mock.module("../api/logs", () => ({ ...actualLogs, addLog: (entry: unknown) => logged.push(entry) }));
mock.module("../api/sse", () => ({ ...actualSse, touchStream: () => {} }));

const { runStreamingToolLoop } = await import("./tool-loop");
type Adapter = Parameters<typeof runStreamingToolLoop>[0];
type Round = Awaited<ReturnType<Adapter["readRound"]>>;

const assistant = { id: "a1", mcpServers: [] } as never;

function okResponse(): Response {
  return new Response("", { status: 200 });
}

function hooksFixture(executeTool?: (call: { function: { name: string } }) => Promise<{ output: never[] }>) {
  const events: Array<Record<string, unknown>> = [];
  return {
    events,
    hooks: {
      conversation: { id: "c1", title: "t" },
      node: { id: "n1" },
      message: { id: "m1", role: "ASSISTANT", parts: [] as unknown[], annotations: [], createdAt: 0, finishedAt: null },
      sink: (event: Record<string, unknown>) => events.push(event),
      executeTool: executeTool ?? (async () => ({ output: [] })),
    } as never,
  };
}

function baseAdapter(rounds: Round[]): Adapter {
  let call = 0;
  return {
    providerItem: { id: "p1", name: "TestProvider" } as never,
    logUrl: "http://test/chat",
    logHeaders: {},
    fetchRound: async () => okResponse(),
    readRound: async () => {
      const round = rounds[Math.min(call, rounds.length - 1)];
      call += 1;
      return round;
    },
    encodeNextTurn: (result, toolResults) => ({ turn: call, resultCount: toolResults.length }),
    logResponseBody: () => "body",
    joinTextWithNewline: false,
    toolCardsCreatedInStream: true,
    finishReasoningOnFinal: false,
    exhaustedError: "exhausted",
    headerTimeoutMs: () => 0,
  };
}

const noTools = (text: string): Round => ({ text, toolCalls: [], replay: null });
const withTool = (text: string, name = "do_it"): Round => ({
  text,
  toolCalls: [{ id: "tc1", name, arguments: "{}" }],
  replay: null,
});

describe("turns and return values", () => {
  test("single turn without tools returns text; empty text falls back to (empty response)", async () => {
    const { hooks } = hooksFixture();
    expect(await runStreamingToolLoop(baseAdapter([noTools("hello")]), {}, assistant, undefined, hooks)).toBe("hello");
    expect(await runStreamingToolLoop(baseAdapter([noTools("")]), {}, assistant, undefined, hooks)).toBe("(empty response)");
  });

  test("tool turn progression: executes tool -> encodeNextTurn -> returns next turn text; accumulates by mode", async () => {
    const executed: string[] = [];
    const { hooks, events } = hooksFixture(async (call) => {
      executed.push(call.function.name);
      return { output: [] };
    });
    const adapter = baseAdapter([withTool("turn 1"), noTools("turn 2")]);
    adapter.joinTextWithNewline = true;
    const encoded: unknown[] = [];
    const origEncode = adapter.encodeNextTurn;
    adapter.encodeNextTurn = (result, toolResults) => {
      encoded.push(toolResults.map((t) => t.call.id));
      return origEncode(result, toolResults);
    };
    const out = await runStreamingToolLoop(adapter, {}, assistant, undefined, hooks);
    expect(out).toBe("turn 1\nturn 2");
    expect(executed).toEqual(["do_it"]);
    expect(encoded).toEqual([["tc1"]]);
    expect(events.some((e) => e.kind === "tool_result" && e.toolCallId === "tc1")).toBe(true);
  });

  test("OpenAI mode: concatenates without newline + loop creates card (tool_call_created)", async () => {
    const { hooks, events } = hooksFixture();
    const adapter = baseAdapter([withTool("A"), noTools("B")]);
    adapter.toolCardsCreatedInStream = false;
    expect(await runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).toBe("AB");
    expect(events.some((e) => e.kind === "tool_call_created" && e.toolCallId === "tc1")).toBe(true);
  });

  test("generationMs: emits cumulative value each turn (even without upstream usage), excluding tool execution time", async () => {
    const { hooks, events } = hooksFixture(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120)); // Simulate slow tool
      return { output: [] };
    });
    const adapter = baseAdapter([withTool("A"), noTools("B")]);
    const wallStarted = Date.now();
    await runStreamingToolLoop(adapter, {}, assistant, undefined, hooks);
    const wallMs = Date.now() - wallStarted;
    const usageEvents = events.filter((e) => e.kind === "usage") as Array<{ usage: { generationMs?: number } }>;
    // Emitted once per turn (even when rounds have no usage).
    expect(usageEvents.length).toBe(2);
    const last = usageEvents[usageEvents.length - 1]!.usage.generationMs!;
    const first = usageEvents[0]!.usage.generationMs!;
    expect(first).toBeGreaterThanOrEqual(0);
    expect(last).toBeGreaterThanOrEqual(first); // Monotonically cumulative
    // Total includes 120ms tool execution; pure generation (mock readRound returns immediately) should be much smaller (generous margin for CI jitter).
    expect(last).toBeLessThanOrEqual(Math.max(wallMs - 100, 1));
  });
});

describe("approval and errors", () => {
  test("skips entire batch on pending tool and returns accumulated text", async () => {
    let executedCount = 0;
    const { hooks } = hooksFixture(async () => {
      executedCount += 1;
      return { output: [] };
    });
    const adapter = baseAdapter([
      { text: "prefix", toolCalls: [{ id: "t1", name: "do_it", arguments: "{}" }, { id: "t2", name: "ask_user", arguments: "{}" }], replay: null },
    ]);
    expect(await runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).toBe("prefix");
    expect(executedCount).toBe(0);
  });

  test("wraps tool execution throw as error output and continues loop", async () => {
    const { hooks, events } = hooksFixture(async () => {
      throw new Error("tool boom");
    });
    const adapter = baseAdapter([withTool("A"), noTools("B")]);
    expect(await runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).toBe("AB");
    const toolResult = events.find((e) => e.kind === "tool_result") as { output: Array<{ type: string }> };
    expect(toolResult.output.length).toBeGreaterThan(0);
  });

  test("throws adapter message when MAX_TOOL_STEPS is exceeded", async () => {
    const { hooks } = hooksFixture();
    const adapter = baseAdapter([withTool("x")]); // Always returns tool turn
    await expect(runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).rejects.toThrow("exhausted");
  });

  test("throws provider name and status code on !ok response and logs error", async () => {
    const { hooks } = hooksFixture();
    const adapter = baseAdapter([noTools("x")]);
    adapter.fetchRound = async () => new Response("bad key", { status: 401 });
    logged.length = 0;
    await expect(runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).rejects.toThrow("TestProvider 401");
    expect(logged.some((l) => (l as { ok: boolean }).ok === false)).toBe(true);
  });

  test("R3-4: abort after stream throws AbortError (unified across all 3 providers)", async () => {
    const { hooks } = hooksFixture();
    const controller = new AbortController();
    const adapter = baseAdapter([withTool("x")]);
    adapter.readRound = async () => {
      controller.abort();
      return withTool("x");
    };
    await expect(runStreamingToolLoop(adapter, {}, assistant, controller.signal, hooks)).rejects.toThrow("Generation stopped");
  });

  test("R3-4: remaining tools in turn do not run after stop (checks abort before each iteration)", async () => {
    const controller = new AbortController();
    const executed: string[] = [];
    const { hooks } = hooksFixture(async (call) => {
      executed.push(call.function.name);
      controller.abort(); // User clicks stop after first tool
      return { output: [] };
    });
    // Batch of two tools: abort after first must block second
    const adapter = baseAdapter([
      { text: "batch", toolCalls: [{ id: "t1", name: "tool_a", arguments: "{}" }, { id: "t2", name: "tool_b", arguments: "{}" }], replay: null },
    ]);
    await expect(runStreamingToolLoop(adapter, {}, assistant, controller.signal, hooks)).rejects.toThrow("Generation stopped");
    expect(executed).toEqual(["tool_a"]);
  });
});

describe("non-stream fallback (OpenAI capability)", () => {
  test("fetch failure -> fallback retry succeeds; makeBody applied; sink receives hint", async () => {
    const { hooks, events } = hooksFixture();
    const bodies: Array<Record<string, unknown>> = [];
    let fetchCalls = 0;
    const adapter = baseAdapter([noTools("recovered")]);
    adapter.nonStreamFallback = {
      makeBody: (b) => ({ ...b, stream: false }),
      connectHint: "\nConnection failed, retrying...",
      interruptHint: "\nInterrupted, retrying...",
    };
    adapter.fetchRound = async (requestBody) => {
      bodies.push(requestBody);
      fetchCalls += 1;
      if (fetchCalls === 1) throw new Error("ECONNRESET");
      return okResponse();
    };
    expect(await runStreamingToolLoop(adapter, { stream: true }, assistant, undefined, hooks)).toBe("recovered");
    expect(bodies[0]).toEqual({ stream: true });
    expect(bodies[1]!.stream).toBe(false); // makeBody overrides stream
    expect(events.some((e) => e.kind === "reasoning_delta" && String(e.text).includes("Connection failed, retrying"))).toBe(true);
  });

  test("stream interruption -> fallback retry; throws if second attempt also fails", async () => {
    const { hooks } = hooksFixture();
    const adapter = baseAdapter([noTools("x")]);
    adapter.nonStreamFallback = { makeBody: (b) => b, connectHint: "c", interruptHint: "i" };
    adapter.readRound = async () => {
      throw new Error("stream cut");
    };
    await expect(runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).rejects.toThrow("stream cut");
  });

  test("throws directly on fetch failure when fallback is unavailable", async () => {
    const { hooks } = hooksFixture();
    const adapter = baseAdapter([noTools("x")]);
    adapter.fetchRound = async () => {
      throw new Error("no fallback");
    };
    await expect(runStreamingToolLoop(adapter, {}, assistant, undefined, hooks)).rejects.toThrow("no fallback");
  });
});

describe("user-level non-streaming (Topic 9: assistant disables streaming)", () => {
  const nsAssistant = { id: "a1", mcpServers: [], streamOutput: false } as never;

  test("transforms every turn via makeNonStreamBody and passes nonStream=true to fetch/read", async () => {
    const { hooks } = hooksFixture();
    const bodies: Array<Record<string, unknown>> = [];
    const flags: Array<boolean | undefined> = [];
    const adapter = baseAdapter([withTool("A"), noTools("B")]);
    adapter.makeNonStreamBody = (b) => ({ ...b, stream: false });
    const origRead = adapter.readRound;
    adapter.fetchRound = async (requestBody, _round, _sig, nonStream) => {
      bodies.push(requestBody);
      flags.push(nonStream);
      return okResponse();
    };
    adapter.readRound = async (response, sig, nonStream) => {
      flags.push(nonStream);
      return origRead(response, sig, nonStream);
    };
    expect(await runStreamingToolLoop(adapter, { stream: true }, nsAssistant, undefined, hooks)).toBe("AB");
    expect(bodies).toHaveLength(2);
    expect(bodies.every((b) => b.stream === false)).toBe(true);
    expect(flags.every((f) => f === true)).toBe(true);
  });

  test("does not fallback-retry in user non-stream mode: throws directly without extra billable requests", async () => {
    const { hooks } = hooksFixture();
    const adapter = baseAdapter([noTools("x")]);
    adapter.makeNonStreamBody = (b) => b;
    adapter.nonStreamFallback = { makeBody: (b) => b, connectHint: "c", interruptHint: "i" };
    let fetchCalls = 0;
    adapter.fetchRound = async () => {
      fetchCalls += 1;
      throw new Error("boom");
    };
    await expect(runStreamingToolLoop(adapter, {}, nsAssistant, undefined, hooks)).rejects.toThrow("boom");
    expect(fetchCalls).toBe(1);
  });

  test("stays streaming when adapter does not declare makeNonStreamBody", async () => {
    const { hooks } = hooksFixture();
    const bodies: Array<Record<string, unknown>> = [];
    const adapter = baseAdapter([noTools("streamed")]);
    adapter.fetchRound = async (requestBody, _round, _sig, nonStream) => {
      bodies.push({ ...requestBody, nonStreamFlag: nonStream ?? false });
      return okResponse();
    };
    expect(await runStreamingToolLoop(adapter, { stream: true }, nsAssistant, undefined, hooks)).toBe("streamed");
    expect(bodies[0]).toEqual({ stream: true, nonStreamFlag: false });
  });
});
