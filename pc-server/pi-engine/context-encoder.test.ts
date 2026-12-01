// pi-engine/context-encoder.test.ts — DB->pi context encoder unit tests (P7)
//
// Asserts on manager.buildSessionContext().messages (what createAgentSession actually consumes)
// rather than intermediate encoder shapes.

import { describe, expect, test } from "bun:test";

import { SessionManager } from "../../pi/packages/coding-agent/src/core/session-manager.ts";
import type { JsonValue, Message, Model, ToolPart } from "../foundation/types";
import { message } from "../foundation/utils";
import { effectiveEngineCompaction, seedPiSessionFromHistory, type EngineCompactionRecord } from "./context-encoder";

const model = { modelId: "test-model", inputModalities: ["TEXT", "IMAGE"] } as unknown as Model;

function seed(history: Message[], compactions?: EngineCompactionRecord[], syntheticIds?: Set<string>) {
  const manager = SessionManager.inMemory(process.cwd());
  const result = seedPiSessionFromHistory({ manager, history, model, compactions, syntheticIds });
  return { manager, result, messages: manager.buildSessionContext().messages };
}

function toolPart(partial: Partial<ToolPart> & Pick<ToolPart, "toolCallId" | "toolName">): ToolPart {
  return {
    type: "tool",
    input: "{}",
    output: [],
    approvalState: { type: "auto" },
    ...partial,
  } as ToolPart;
}

const zeroUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function fidelity(messages: JsonValue): JsonValue {
  return {
    type: "pi-fidelity",
    v: 1,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-x",
    messages,
  };
}

describe("DB->pi encoder: user rows", () => {
  test("text + data image -> UserMessage with text first, image after", () => {
    const user = message("USER", [
      { type: "text", text: "Look at this image" },
      { type: "image", url: "data:image/png;base64,QUJD" },
    ]);
    const { messages } = seed([user]);
    expect(messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this image" },
          { type: "image", data: "QUJD", mimeType: "image/png" },
        ],
        timestamp: Date.parse(user.createdAt),
      },
    ]);
  });

  test("empty user row is omitted from context", () => {
    const { messages } = seed([message("USER", [])]);
    expect(messages).toEqual([]);
  });
});

describe("DB->pi encoder: fidelity path", () => {
  test("signature/grouping/tool-result round-trip: parts restore to assistant->toolResult->assistant", () => {
    const call = toolPart({
      toolCallId: "call-a",
      toolName: "read",
      input: '{"path":"a.txt"}',
      output: [{ type: "text", text: "file contents" }],
    });
    const row = message("ASSISTANT", [
      { type: "reasoning", reasoning: "Check the file first" },
      call,
      { type: "text", text: "Conclusion: OK" },
    ]);
    row.annotations = [
      fidelity([
        [
          { type: "thinking", len: 20, sig: "sig-1" },
          { type: "toolCall", toolCallId: "call-a" },
        ],
        [{ type: "text", len: 14 }],
      ]),
    ];
    const { messages, result } = seed([row]);
    const ts = Date.parse(row.createdAt);
    expect(messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Check the file first", thinkingSignature: "sig-1" },
          { type: "toolCall", id: "call-a", name: "read", arguments: { path: "a.txt" } },
        ],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-x",
        usage: zeroUsage,
        stopReason: "toolUse",
        timestamp: ts,
      },
      {
        role: "toolResult",
        toolCallId: "call-a",
        toolName: "read",
        content: [{ type: "text", text: "file contents" }],
        isError: false,
        timestamp: ts,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Conclusion: OK" }],
        api: "anthropic-messages",
        provider: "anthropic",
        model: "claude-x",
        usage: zeroUsage,
        stopReason: "stop",
        timestamp: ts,
      },
    ]);
    expect(result.degradedMessageIds).toEqual([]);
  });

  test("merged text part across engine messages: len cursor splits back accurately", () => {
    const row = message("ASSISTANT", [{ type: "text", text: "AB" }]);
    row.annotations = [fidelity([[{ type: "text", len: 1 }], [{ type: "text", len: 1 }]])];
    const { messages } = seed([row]);
    expect(messages.map((m) => (m as { content: unknown }).content)).toEqual([
      [{ type: "text", text: "A" }],
      [{ type: "text", text: "B" }],
    ]);
  });

  test("redacted thinking (len 0, no part) restores in place with signature payload", () => {
    const row = message("ASSISTANT", [{ type: "text", text: "OK" }]);
    row.annotations = [
      fidelity([
        [
          { type: "thinking", len: 0, sig: "enc-payload", redacted: true },
          { type: "text", len: 2 },
        ],
      ]),
    ];
    const { messages } = seed([row]);
    expect((messages[0] as { content: unknown[] }).content).toEqual([
      { type: "thinking", thinking: "", thinkingSignature: "enc-payload", redacted: true },
      { type: "text", text: "OK" },
    ]);
  });

  test("mismatched annotation (edited history) -> degrades to legacy, strips thinking, records in degraded", () => {
    const row = message("ASSISTANT", [
      { type: "reasoning", reasoning: "Prior reasoning" },
      { type: "text", text: "Edited body" },
    ]);
    row.annotations = [fidelity([[{ type: "thinking", len: 999, sig: "sig-stale" }, { type: "text", len: 2 }]])];
    const { messages, result } = seed([row]);
    expect(messages).toEqual([
      expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "Edited body" }],
        stopReason: "stop",
      }),
    ]);
    expect(result.degradedMessageIds).toEqual([row.id]);
  });
});

describe("DB->pi encoder: legacy path (unannotated rows)", () => {
  test("heuristic grouping: splits after tool run on non-tool part; strips thinking", () => {
    const t1 = toolPart({ toolCallId: "c-1", toolName: "bash", output: [{ type: "text", text: "out-1" }] });
    const t2 = toolPart({ toolCallId: "c-2", toolName: "read", output: [{ type: "text", text: "out-2" }] });
    const row = message("ASSISTANT", [
      { type: "reasoning", reasoning: "Thinking to strip" },
      { type: "text", text: "Intro text" },
      t1,
      t2,
      { type: "text", text: "Closing text" },
    ]);
    const { messages, result } = seed([row]);
    expect(result.degradedMessageIds).toEqual([row.id]);
    expect(messages.map((m) => m.role)).toEqual(["assistant", "toolResult", "toolResult", "assistant"]);
    expect((messages[0] as { content: unknown[] }).content).toEqual([
      { type: "text", text: "Intro text" },
      { type: "toolCall", id: "c-1", name: "bash", arguments: {} },
      { type: "toolCall", id: "c-2", name: "read", arguments: {} },
    ]);
    expect((messages[3] as { content: unknown[] }).content).toEqual([{ type: "text", text: "Closing text" }]);
  });
});

describe("DB->pi encoder: tool result reverse channels", () => {
  function seededToolResults(tools: ToolPart[]) {
    const row = message("ASSISTANT", [...tools, { type: "text", text: "Done" }]);
    const { messages } = seed([row]);
    return messages.filter((m) => m.role === "toolResult");
  }

  test("{error} payload -> isError + text; empty output -> deterministic interrupted placeholder", () => {
    const [errored, interrupted] = seededToolResults([
      toolPart({ toolCallId: "c-e", toolName: "bash", output: [{ error: "boom" } as never] }),
      toolPart({ toolCallId: "c-i", toolName: "bash", output: [] }),
    ]);
    expect(errored).toMatchObject({ isError: true, content: [{ type: "text", text: "boom" }] });
    expect(interrupted).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "Tool execution was interrupted before producing a result." }],
    });
  });

  test("app channel -> recomputes openAiToolOutput; verbatim channel -> decodes data image, skips empty carrier", () => {
    const [app, workspace] = seededToolResults([
      toolPart({
        toolCallId: "c-app",
        toolName: "search_web",
        output: [
          { type: "text", text: "1. Result", metadata: { pi: { src: "app" } } },
          { type: "image", url: "/api/files/img-1.png" },
        ],
      }),
      toolPart({
        toolCallId: "c-ws",
        toolName: "read",
        output: [
          { type: "text", text: "", metadata: { workspace: { kind: "read" } } },
          { type: "image", url: "data:image/png;base64,QUJD" },
        ],
      }),
    ]);
    // app channel: single text via openAiToolOutput(entries)
    expect(app).toMatchObject({ isError: false, content: [{ type: "text", text: "1. Result" }] });
    // verbatim channel: skip empty text carrier, decode data image to ImageContent
    expect(workspace).toMatchObject({
      isError: false,
      content: [{ type: "image", data: "QUJD", mimeType: "image/png" }],
    });
  });
});

describe("DB->pi encoder: compaction and determinism", () => {
  function compactionFixture() {
    const user1 = message("USER", [{ type: "text", text: "First question" }]);
    const asst1 = message("ASSISTANT", [{ type: "text", text: "Old answer 1" }]);
    asst1.annotations = [fidelity([[{ type: "text", len: 4 }]])];
    const user2 = message("USER", [{ type: "text", text: "Second question" }]);
    const asst2 = message("ASSISTANT", [{ type: "text", text: "New answer 2" }]);
    asst2.annotations = [fidelity([[{ type: "text", len: 4 }]])];
    return { history: [user1, asst1, user2, asst2], user2 };
  }

  test("compaction record: keeps messages from cut point onward, replaces earlier history with summary", () => {
    const { history, user2 } = compactionFixture();
    const { messages } = seed(history, [
      { cutMessageId: user2.id, summary: "Earlier: user asked first question and received answer.", tokensBefore: 1234 },
    ]);
    const flat = JSON.stringify(messages);
    expect(flat).toContain("Earlier: user asked first question and received answer.");
    expect(flat).not.toContain("Old answer 1");
    expect(flat).toContain("Second question");
    expect(flat).toContain("New answer 2");
  });

  test("deleted cut message -> skips stale compaction record and falls back to full history", () => {
    const { history } = compactionFixture();
    const { messages } = seed(history, [{ cutMessageId: "gone", summary: "Stale summary", tokensBefore: 9 }]);
    const flat = JSON.stringify(messages);
    expect(flat).not.toContain("Stale summary");
    expect(flat).toContain("Old answer 1");
  });

  test("cache invariant: seeding same history twice produces byte-identical context", () => {
    const { history, user2 } = compactionFixture();
    const records: EngineCompactionRecord[] = [{ cutMessageId: user2.id, summary: "Summary", tokensBefore: 42 }];
    const first = seed(history, records).messages;
    const second = seed(history, records).messages;
    // Strip wall-clock timestamps added by pi appendCompaction before comparing content equality.
    const stripClock = (messages: unknown) => JSON.stringify(messages, (key, value) => (key === "timestamp" ? undefined : value));
    expect(stripClock(second)).toBe(stripClock(first));
  });
});

describe("DB->pi encoder: P9 synthetic rows", () => {
  /** P9 shape: window = [top injection (synthetic USER), cut user2, asst2, bottom injection (synthetic USER)]. */
  function syntheticFixture() {
    const user1 = message("USER", [{ type: "text", text: "Old question" }]);
    const asst1 = message("ASSISTANT", [{ type: "text", text: "Old answer" }]);
    const user2 = message("USER", [{ type: "text", text: "New question" }]);
    const asst2 = message("ASSISTANT", [{ type: "text", text: "New answer" }]);
    const topInjection = message("USER", [{ type: "text", text: "TOP_INJECTION" }]);
    const assistantInjection = message("ASSISTANT", [{ type: "text", text: "ASSISTANT_INJECTION" }]);
    const bottomInjection = message("USER", [{ type: "text", text: "BOTTOM_INJECTION" }]);
    const history = [topInjection, user2, assistantInjection, asst2, bottomInjection];
    const syntheticIds = new Set([topInjection.id, assistantInjection.id, bottomInjection.id]);
    const compactions: EngineCompactionRecord[] = [{ cutMessageId: user2.id, summary: "Old history summary", tokensBefore: 100 }];
    return { user1, asst1, user2, asst2, history, syntheticIds, compactions };
  }

  test("synthetic USER/ASSISTANT rows encode normally but are excluded from cut map and degraded list", () => {
    const { history, syntheticIds, compactions, user2, asst2 } = syntheticFixture();
    const { messages, result } = seed(history, compactions, syntheticIds);
    const flat = JSON.stringify(messages);
    // Full sequence enters model context (injections are preserved).
    expect(flat).toContain("TOP_INJECTION");
    expect(flat).toContain("ASSISTANT_INJECTION");
    expect(flat).toContain("BOTTOM_INJECTION");
    // Excluded from cut-point map and degraded list.
    expect([...result.entryIdsByMessageId.keys()]).toEqual([user2.id, asst2.id]);
    expect(result.degradedMessageIds).toEqual([asst2.id]);
  });

  test("compaction replay + synthetic rows: window anchor keeps top injection visible after compaction", () => {
    const { history, syntheticIds, compactions } = syntheticFixture();
    const { messages } = seed(history, compactions, syntheticIds);
    const flat = JSON.stringify(messages);
    // Summary replaces pre-cut history while synthetic injections remain visible.
    expect(flat).toContain("Old history summary");
    expect(flat).not.toContain("Old question");
    expect(flat).toContain("TOP_INJECTION");
    expect(flat).toContain("New question");
  });

  test("effectiveEngineCompaction: valid encodable cut -> active; empty/deleted -> ignored; picks latest", () => {
    const { user1, asst1, user2 } = syntheticFixture();
    const emptyRow = message("USER", []); // Encodes to zero entries
    const history = [user1, asst1, emptyRow, user2];
    const valid = { cutMessageId: user2.id, summary: "s1", tokensBefore: 1 };
    expect(effectiveEngineCompaction([valid], history, model)).toBe(valid);
    // Cut pointing to zero-entry row is ignored.
    expect(effectiveEngineCompaction([{ cutMessageId: emptyRow.id, summary: "s2", tokensBefore: 1 }], history, model)).toBeNull();
    // Cut not in sequence (deleted/branched) is ignored.
    expect(effectiveEngineCompaction([{ cutMessageId: "gone", summary: "s3", tokensBefore: 1 }], history, model)).toBeNull();
    // Picks the latest valid record.
    const older = { cutMessageId: user1.id, summary: "older", tokensBefore: 1 };
    expect(effectiveEngineCompaction([older, valid], history, model)).toBe(valid);
  });

  test("effectiveEngineCompaction matches encoder replay predicate", () => {
    const { user1, asst1, user2, asst2, history, syntheticIds, compactions } = syntheticFixture();
    const effective = effectiveEngineCompaction(compactions, [user1, asst1, user2, asst2], model);
    expect(effective?.cutMessageId).toBe(user2.id);
    const { messages } = seed(history, compactions, syntheticIds);
    // Encoder replays any record deemed effective by effectiveEngineCompaction.
    expect(JSON.stringify(messages)).toContain("Old history summary");
  });
});
