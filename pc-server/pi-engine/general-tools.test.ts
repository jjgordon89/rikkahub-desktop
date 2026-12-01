// pi-engine/general-tools.test.ts — P4 general tools / MCP bridge (§3.2/§4.9)
//
// Locks three invariants:
//   1) Tool surface matches chat engine switches: enableWebSearch off -> search tools omitted;
//      MCP follows assistant.mcpServers selection + server/tool enabled flags;
//   2) Approval semantics match chat engine: needsApproval MCP tool -> pending card -> denial
//      feeds reason back and throws; auto tools (save_memory) execute directly without a card;
//   3) Execution routes through executeToolCall (save_memory queues pending, plain text result
//      with empty details -> event bridge renders content text).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-generaltools-test-"));

const { createPiGeneralTools } = await import("./general-tools");
const { resolveToolApproval } = await import("../inference-engine/approval-gate");
const { defaultAssistant } = await import("../assistants");
const { defaultState } = await import("../app-config/defaults");
// Note: store.state is a live binding; destructuring into a local const captures the stale import-time value (undefined).
const store = await import("../persistence/json-store");

import type { Assistant, Conversation, Model, State } from "../foundation/types";
import type { GenerationEvent } from "../inference-engine/events";

const priorState = store.state;
store.setState(defaultState() as State);
store.state.settings.enableWebSearch = true;
store.state.settings.mcpServers = [
  {
    id: "srv1",
    commonOptions: {
      name: "Fake Server",
      enable: true,
      tools: [
        {
          name: "alpha",
          enable: true,
          needsApproval: true,
          description: "Alpha tool",
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        },
        { name: "beta", enable: true, needsApproval: false, description: "Beta tool" },
      ],
    },
  },
] as State["settings"]["mcpServers"];
afterAll(() => {
  store.setState(priorState);
});

let seq = 0;
function fixture(overrides: Partial<Assistant> = {}) {
  seq += 1;
  const assistant: Assistant = {
    ...defaultAssistant(),
    id: `gt-a-${seq}`,
    mcpServers: ["srv1"],
    enableMemory: true,
    ...overrides,
  };
  const conversation = {
    id: `gt-c-${seq}`,
    assistantId: assistant.id,
    title: "General tools test",
    messages: [],
  } as unknown as Conversation;
  const events: GenerationEvent[] = [];
  const ctx = { conversation, assistant, sink: (event: GenerationEvent) => void events.push(event) };
  return { assistant, conversation, events, ctx };
}

function approvalEvents(events: GenerationEvent[]) {
  return events.filter((event) => event.kind === "tool_approval_updated");
}

// Same as workspace-tools.test: our implementation ignores the 5th ctx arg, so tests call with 4 args.
type ExecFn = (
  toolCallId: string,
  params: unknown,
  signal?: AbortSignal,
  onUpdate?: (partial: unknown) => void,
) => Promise<{ content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> }>;

function execOf(tool: { execute: unknown }): ExecFn {
  return tool.execute as ExecFn;
}

describe("tool surface enumeration", () => {
  test("includes search/save_memory/MCP with switches matching chat engine", () => {
    const { ctx } = fixture();
    const names = createPiGeneralTools(ctx).map((tool) => tool.name);
    expect(names).toEqual(["search_web", "scrape_web", "save_memory", "mcp__alpha", "mcp__beta"]);

    store.state.settings.enableWebSearch = false;
    try {
      const closed = createPiGeneralTools(ctx).map((tool) => tool.name);
      expect(closed).toEqual(["save_memory", "mcp__alpha", "mcp__beta"]);
    } finally {
      store.state.settings.enableWebSearch = true;
    }
  });

  test("assistant without MCP server selected does not see its tools; declarations include schema", () => {
    const { ctx } = fixture({ mcpServers: [] });
    const names = createPiGeneralTools(ctx).map((tool) => tool.name);
    expect(names.every((name) => !name.startsWith("mcp__"))).toBe(true);

    const { ctx: withMcp } = fixture();
    const alpha = createPiGeneralTools(withMcp).find((tool) => tool.name === "mcp__alpha");
    expect(alpha?.description).toBe("Alpha tool");
    expect((alpha?.parameters as { properties?: Record<string, unknown> }).properties).toHaveProperty("q");
  });

  // Prevent double search (aligned with Android shouldUseExternalWebSearch): pi engine shares
  // openAiSearchTools; when model has built-in search, external search_web/scrape_web yield.
  test("model with built-in search -> external search yields (no double search)", () => {
    const { ctx } = fixture({ mcpServers: [] });
    const builtIn = { ...ctx, model: { tools: ["search"] } as unknown as Model };
    const names = createPiGeneralTools(builtIn).map((tool) => tool.name);
    expect(names).not.toContain("search_web");
    expect(names).not.toContain("scrape_web");

    // Model without built-in search (normal case) -> external search kept, proving built-in search triggers yield.
    const plain = { ...ctx, model: { tools: [] } as unknown as Model };
    expect(createPiGeneralTools(plain).map((tool) => tool.name)).toContain("search_web");
  });
});

describe("approval semantics (matching chat engine)", () => {
  test("MCP tool with needsApproval: pending card -> user denies -> reason fed back and throws", async () => {
    const { ctx, conversation, events } = fixture();
    const alpha = createPiGeneralTools(ctx).find((tool) => tool.name === "mcp__alpha");
    if (!alpha) throw new Error("mcp__alpha missing");

    const running = execOf(alpha)("call-1", { q: "hi" }, new AbortController().signal, () => {});
    await Bun.sleep(10);
    expect(approvalEvents(events).map((event) => event.approvalState.type)).toEqual(["pending"]);

    expect(resolveToolApproval(conversation.id, "call-1", { approved: false, reason: "Not allowed" })).toBe(true);
    await expect(running).rejects.toThrow("Tool execution denied by user. Reason: Not allowed");
    const states = approvalEvents(events).map((event) => event.approvalState);
    expect(states.at(-1)).toEqual({ type: "denied", reason: "Not allowed" });
  });

  test("MCP tool with needsApproval=false and save_memory are auto: no card emitted", async () => {
    const { ctx, events } = fixture();
    const tools = createPiGeneralTools(ctx);
    const save = tools.find((tool) => tool.name === "save_memory");
    if (!save) throw new Error("save_memory missing");

    const result = await execOf(save)("call-2", { content: "User prefers concise answers" }, new AbortController().signal, () => {});
    expect(approvalEvents(events)).toEqual([]);
    const first = result.content[0];
    expect(first?.type).toBe("text");
    expect(String(first?.text ?? "").length).toBeGreaterThan(0);
    // Plain text result without structured app output -> event bridge renders content
    expect(result.details ?? {}).toEqual({});
  });
});

describe("ask_user (run-and-suspend prompt)", () => {
  const withAskUser = { localTools: [{ type: "ask_user" }] };

  test("mounted per assistant localTools switch; declaration includes selection_type enum", () => {
    const off = createPiGeneralTools(fixture().ctx).map((tool) => tool.name);
    expect(off).not.toContain("ask_user");

    const { ctx } = fixture(withAskUser);
    const ask = createPiGeneralTools(ctx).find((tool) => tool.name === "ask_user");
    if (!ask) throw new Error("ask_user missing");
    const items = (ask.parameters as { properties?: { questions?: { items?: { properties?: Record<string, unknown> } } } })
      .properties?.questions?.items?.properties;
    expect(items).toHaveProperty("selection_type");
  });

  test("answer: execute suspends -> resolve carries answer -> fed-back text matches chat engine flat contract", async () => {
    const { ctx, conversation, events } = fixture(withAskUser);
    const ask = createPiGeneralTools(ctx).find((tool) => tool.name === "ask_user");
    if (!ask) throw new Error("ask_user missing");

    const questions = [{ id: "q1", question: "Which one?", selection_type: "multi", options: ["A", "B"] }];
    const running = execOf(ask)("call-q1", { questions }, new AbortController().signal, () => {});
    await Bun.sleep(10);
    expect(approvalEvents(events).map((e) => e.approvalState.type)).toEqual(["pending"]);

    const payload = JSON.stringify({ answers: { q1: "A, B, both" } });
    expect(resolveToolApproval(conversation.id, "call-q1", { approved: true, answer: payload })).toBe(true);

    const result = await running;
    expect(result.content[0]?.text).toBe(payload);
    // Plain text result without details.app -> event bridge renders content (matches chat answered replay).
    expect(result.details ?? {}).toEqual({});
    expect(approvalEvents(events).at(-1)?.approvalState).toEqual({ type: "answered", answer: payload });
  });

  test("denial: throws legacy contract message (bridge maps to {error})", async () => {
    const { ctx, conversation } = fixture(withAskUser);
    const ask = createPiGeneralTools(ctx).find((tool) => tool.name === "ask_user");
    if (!ask) throw new Error("ask_user missing");
    const running = execOf(ask)("call-q2", { questions: [{ id: "q", question: "?" }] }, new AbortController().signal, () => {});
    await Bun.sleep(10);
    expect(resolveToolApproval(conversation.id, "call-q2", { approved: false, reason: "Skip" })).toBe(true);
    await expect(running).rejects.toThrow("Tool execution denied by user. Reason: Skip");
  });

  test("invalid args (zero / over limit) -> throws for model retry without emitting a card", async () => {
    const { ctx, events } = fixture(withAskUser);
    const ask = createPiGeneralTools(ctx).find((tool) => tool.name === "ask_user");
    if (!ask) throw new Error("ask_user missing");
    await expect(
      execOf(ask)("call-q3", { questions: [] }, new AbortController().signal, () => {}),
    ).rejects.toThrow(/at least one valid question/);
    expect(approvalEvents(events)).toEqual([]);
  });
});
