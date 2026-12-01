// inference-engine/message-enrichment.test.ts — Contract tests for engine-agnostic message enrichment.

import { describe, expect, test, beforeAll } from "bun:test";
import type { Assistant, Conversation, Message, State } from "../foundation/types";
import { message } from "../foundation/utils";
import { setState } from "../persistence/json-store";
import { enrichMessages, encodableMessages, truncationStartFor, alignContextStart } from "./message-enrichment";

beforeAll(() => {
  setState({
    settings: {
      displaySetting: { userNickname: "Test User" },
      lorebooks: [
        {
          id: "book-1",
          enabled: true,
          entries: [
            { id: "entry-top", enabled: true, constantActive: true, position: "top_of_chat", role: "USER", content: "TOP_INJECTION_TEXT" },
            { id: "entry-bottom", enabled: true, constantActive: true, position: "bottom_of_chat", role: "USER", content: "BOTTOM_INJECTION_TEXT" },
          ],
        },
      ],
      modeInjections: [],
      chatModelId: "m1",
    },
  } as unknown as State);
});

function assistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: "a1",
    chatModelId: null,
    name: "Test Assistant",
    avatar: { type: "dummy" },
    useAssistantAvatar: false,
    tags: [],
    systemPrompt: "You are helpful.",
    temperature: null,
    topP: null,
    contextMessageLimit: 0,
    streamOutput: true,
    enableMemory: false,
    useGlobalMemory: false,
    enableRecentChatsReference: false,
    messageTemplate: "{{ message }}",
    presetMessages: [],
    quickMessageIds: [],
    regexes: [],
    reasoningLevel: "AUTO",
    maxTokens: null,
    customHeaders: [],
    customBodies: [],
    mcpServers: [],
    mcpToolOverrides: {},
    localTools: [],
    background: null,
    backgroundOpacity: 1,
    modeInjectionIds: [],
    lorebookIds: [],
    enabledSkills: [],
    enableTimeReminder: false,
    allowConversationSystemPrompt: false,
    allowConversationPromptInjection: false,
    ...overrides,
  };
}

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "conv-1",
    assistantId: "a1",
    systemPrompt: null,
    title: "",
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    modeInjectionIds: [],
    lorebookIds: [],
    workspaceId: null,
    workspaceCwd: null,
    engineCompactions: null,
    ...overrides,
  };
}

function userMessage(text: string, createdAt: string): Message {
  const msg = message("USER", [{ type: "text", text }]);
  msg.createdAt = createdAt;
  return msg;
}

function assistantMessage(text: string, createdAt: string): Message {
  const msg = message("ASSISTANT", [{ type: "text", text }], "m1");
  msg.createdAt = createdAt;
  return msg;
}

/** Tool message helper: executed=true has output (result), false is a pure call. */
function toolMessage(executed: boolean, createdAt: string, role: "ASSISTANT" | "TOOL" = "ASSISTANT"): Message {
  const msg = message(role, [
    {
      type: "tool",
      toolCallId: `call-${createdAt}`,
      toolName: "get_weather",
      input: "{}",
      output: executed ? [{ type: "text", text: "Sunny 25°" }] : [],
      approvalState: { type: "auto" },
    },
  ]);
  msg.createdAt = createdAt;
  return msg;
}

const model = {
  id: "m1",
  modelId: "test-model",
  displayName: "Test Model",
  type: "CHAT" as const,
  inputModalities: ["TEXT"],
  outputModalities: ["TEXT"],
  abilities: [],
  tools: [],
};

describe("message-enrichment", () => {
  test("template rendering: {{message}} placeholder expands once in enrichment", () => {
    const a = assistant({ messageTemplate: "User said: {{ message }}" });
    const result = enrichMessages([userMessage("hello", "2026-08-22T10:00:00Z")], {
      conversation: conversation(),
      assistant: a,
      model,
    });
    expect(result.messages[0].parts[0]).toMatchObject({ type: "text", text: "User said: hello" });
  });

  test("time reminder: always on first USER, then only when gap >10min", () => {
    const a = assistant({ enableTimeReminder: true });
    const base = [
      userMessage("first", "2026-08-22T10:00:00Z"),
      assistantMessage("reply", "2026-08-22T10:01:00Z"),
      userMessage("second", "2026-08-22T10:05:00Z"), // +5min, no reminder
      assistantMessage("reply2", "2026-08-22T10:06:00Z"),
      userMessage("third", "2026-08-22T10:30:00Z"), // +24min, reminder (minutes)
      assistantMessage("reply3", "2026-08-22T10:31:00Z"),
      userMessage("fourth", "2026-08-22T12:00:00Z"), // +1.5h, reminder (hours)
    ];
    const result = enrichMessages(base, { conversation: conversation(), assistant: a, model });
    const reminders = result.messages.filter((msg) => result.syntheticIds.has(msg.id));
    expect(reminders).toHaveLength(3);
    expect(String((reminders[0].parts[0] as { text: string }).text)).toContain("<time_reminder>");
    expect(String((reminders[0].parts[0] as { text: string }).text)).not.toContain("since last message");
    expect(String((reminders[1].parts[0] as { text: string }).text)).toContain("24 min since last message");
    expect(String((reminders[2].parts[0] as { text: string }).text)).toContain("1 h since last message");
  });

  test("hysteresis truncation: advances in quantized steps when exceeding contextMessageLimit", () => {
    expect(truncationStartFor(10, 0)).toBe(0); // unlimited
    expect(truncationStartFor(10, 10)).toBe(0); // within limit
    expect(truncationStartFor(11, 10)).toBe(0); // over by 1, step=2, floor(1/2)*2=0
    expect(truncationStartFor(12, 10)).toBe(2); // over by 2, start=2
    expect(truncationStartFor(13, 10)).toBe(2); // over by 3, floor(3/2)*2=2
    expect(truncationStartFor(14, 10)).toBe(4); // over by 4, start=4
    const a = assistant({ contextMessageLimit: 2 });
    const base = [
      userMessage("m1", "2026-08-22T10:00:00Z"),
      assistantMessage("r1", "2026-08-22T10:01:00Z"),
      userMessage("m2", "2026-08-22T10:02:00Z"),
      assistantMessage("r2", "2026-08-22T10:03:00Z"),
      userMessage("m3", "2026-08-22T10:04:00Z"),
    ];
    const result = enrichMessages(base, { conversation: conversation(), assistant: a, model });
    // limit=2, 5 items -> step=ceil(2*0.2)=1, start=3, keeps r2/m3
    expect(result.messages.map((msg) => (msg.parts[0] as { text?: string }).text)).toEqual(["r2", "m3"]);
  });

  test("window anchor: anchor after hysteresis start wins", () => {
    const a = assistant({ contextMessageLimit: 2 });
    const base = Array.from({ length: 6 }, (_, i) => userMessage(`m${i}`, `2026-08-22T10:0${i}:00Z`));
    // hysteresis start=4; anchor=5 (later) -> window starts at 5.
    const result = enrichMessages(base, {
      conversation: conversation(),
      assistant: a,
      model,
      windowStartMessageId: base[5].id,
    });
    expect(result.messages.map((msg) => (msg.parts[0] as { text?: string }).text)).toEqual(["m5"]);
  });

  test("window anchor: anchor before hysteresis start yields to truncation", () => {
    const a = assistant({ contextMessageLimit: 2 });
    const base = Array.from({ length: 6 }, (_, i) => userMessage(`m${i}`, `2026-08-22T10:0${i}:00Z`));
    // hysteresis start=4; anchor=1 (earlier) -> still starts at 4.
    const result = enrichMessages(base, {
      conversation: conversation(),
      assistant: a,
      model,
      windowStartMessageId: base[1].id,
    });
    expect(result.messages.map((msg) => (msg.parts[0] as { text?: string }).text)).toEqual(["m4", "m5"]);
  });

  test("window anchor: missing anchor id is ignored", () => {
    const a = assistant({ contextMessageLimit: 2 });
    const base = Array.from({ length: 6 }, (_, i) => userMessage(`m${i}`, `2026-08-22T10:0${i}:00Z`));
    const result = enrichMessages(base, {
      conversation: conversation(),
      assistant: a,
      model,
      windowStartMessageId: "gone",
    });
    expect(result.messages.map((msg) => (msg.parts[0] as { text?: string }).text)).toEqual(["m4", "m5"]);
  });

  test("window anchor: top_of_chat injection at window start, bottom injection before tail", () => {
    const a = assistant({ lorebookIds: ["book-1"] });
    const base = [
      userMessage("m0", "2026-08-22T10:00:00Z"),
      userMessage("m1", "2026-08-22T10:01:00Z"),
      userMessage("m2", "2026-08-22T10:02:00Z"),
    ];
    const result = enrichMessages(base, {
      conversation: conversation(),
      assistant: a,
      model,
      windowStartMessageId: base[1].id, // cut=m1: window=[m1,m2]
    });
    // top goes before m1; bottom goes before the final USER message (matches chat engine).
    const texts = result.messages.map((msg) => (msg.parts[0] as { text?: string }).text);
    expect(texts).toEqual(["TOP_INJECTION_TEXT", "m1", "BOTTOM_INJECTION_TEXT", "m2"]);
    const syntheticTexts = result.messages
      .filter((msg) => result.syntheticIds.has(msg.id))
      .map((msg) => (msg.parts[0] as { text: string }).text);
    expect(syntheticTexts).toEqual(["TOP_INJECTION_TEXT", "BOTTOM_INJECTION_TEXT"]);
    // m0 is before the cut and excluded by window anchor.
    expect(texts).not.toContain("m0");
  });

  test("encodableMessages: strips synthetic messages while keeping real ones", () => {
    const a = assistant({ enableTimeReminder: true, messageTemplate: "Q: {{ message }}" });
    const base = [userMessage("hello", "2026-08-22T10:00:00Z")];
    const enriched = enrichMessages(base, { conversation: conversation(), assistant: a, model });
    const encodable = encodableMessages(enriched.messages, enriched.syntheticIds);
    expect(encodable).toHaveLength(1);
    expect(encodable[0].parts[0]).toMatchObject({ type: "text", text: "Q: hello" });
    expect(encodableMessages(enriched.messages, new Set()).length).toBeGreaterThan(1); // includes reminder if unstripped
  });
});

describe("alignContextStart (tool pair alignment)", () => {
  const t = (s: number) => `2026-08-22T10:${String(s).padStart(2, "0")}:00Z`;

  test("start on executed tool result walks back to pure call", () => {
    // m0 user | c1 call | r2 result | m3 user — start=2 would orphan r2.
    const base = [
      userMessage("m0", t(0)),
      toolMessage(false, t(1)), // c1 call
      toolMessage(true, t(2)), // r2 result (executed)
      userMessage("m3", t(3)),
    ];
    // R1: 2 -> 1 (call); R2: 1 -> 0 (USER m0).
    expect(alignContextStart(base, 2)).toBe(0);
  });

  test("start on pure call walks back to nearest USER", () => {
    const base = [
      userMessage("m0", t(0)),
      assistantMessage("a1", t(1)),
      toolMessage(false, t(2)), // pure call, start lands here
      userMessage("m3", t(3)),
    ];
    // R2: pure call -> walk back to USER m0 (index 0).
    expect(alignContextStart(base, 2)).toBe(0);
  });

  test("start on plain text stays unchanged", () => {
    const base = [
      userMessage("m0", t(0)),
      assistantMessage("a1", t(1)),
      userMessage("m2", t(2)),
      assistantMessage("a3", t(3)),
    ];
    expect(alignContextStart(base, 2)).toBe(2);
    expect(alignContextStart(base, 0)).toBe(0);
  });

  test("executed tool without preceding call does not walk back infinitely", () => {
    // Result without call: R1 keeps original start.
    const base = [
      userMessage("m0", t(0)),
      assistantMessage("a1", t(1)),
      toolMessage(true, t(2)), // result with no matching call
    ];
    expect(alignContextStart(base, 2)).toBe(2);
  });

  test("enrichMessages integration: walks back when hysteresis splits a tool pair", () => {
    // limit=3 -> step=1; N=5 -> hysteresis start=2 (lands on result).
    const a = assistant({ contextMessageLimit: 3 });
    const base = [
      userMessage("m0", t(0)), // idx0 USER
      toolMessage(false, t(1)), // idx1 call
      toolMessage(true, t(2)), // idx2 result (hysteresis start)
      userMessage("m3", t(3)),
      assistantMessage("a4", t(4)),
    ];
    const result = enrichMessages(base, { conversation: conversation(), assistant: a, model });
    // R1: 2 -> 1 (call); R2: 1 -> 0 (USER). Full tool pair preserved.
    expect(alignContextStart(base, 2)).toBe(0);
    expect(result.messages).toHaveLength(5);
    // Invariant: every result in window has a matching call.
    const toolParts = result.messages.flatMap((msg) => msg.parts.filter((p) => p.type === "tool"));
    const executed = toolParts.filter((p) => p.type === "tool" && Array.isArray(p.output) && p.output.length > 0);
    const calls = toolParts.filter((p) => p.type === "tool" && Array.isArray(p.output) && p.output.length === 0);
    expect(executed).toHaveLength(1);
    expect(calls).toHaveLength(1);
    // First message in window is USER, not an orphan result.
    expect(result.messages[0].role).toBe("USER");
  });

  test("enrichMessages integration: keeps complete tool pair in window", () => {
    // limit=3 -> step=1; N=4 -> hysteresis start=1 (lands on call).
    const a = assistant({ contextMessageLimit: 3 });
    const base = [
      userMessage("m0", t(0)),
      toolMessage(false, t(1)), // idx1 call (start)
      toolMessage(true, t(2)), // idx2 result
      userMessage("m3", t(3)),
    ];
    // R2 walks back from idx1 call to USER idx0, keeping call/result paired.
    expect(alignContextStart(base, 1)).toBe(0);
    const result = enrichMessages(base, { conversation: conversation(), assistant: a, model });
    expect(result.messages).toHaveLength(4);
  });
});
