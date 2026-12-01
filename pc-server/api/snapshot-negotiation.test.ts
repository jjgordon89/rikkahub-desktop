// Topic 2 I-1 unit tests: discrimination and stability of snapshot negotiation tokens.
// Contract: unchanged content -> byte-identical token (cache hit); any user-visible change
// (updateAt, title, pin, node/message/part structure, text length, translation, finishedAt) -> token must change.
import { describe, expect, test } from "bun:test";

import { conversationNegotiationToken } from "./snapshot-negotiation";
import { message } from "../foundation/utils";
import type { Conversation, MessagePart } from "../foundation/types";

function conv(overrides?: Partial<Conversation>): Conversation {
  const msg = message("ASSISTANT", [{ type: "text", text: "Answer content" }]);
  msg.id = "m1";
  msg.createdAt = "t0";
  msg.finishedAt = "t1";
  return {
    id: "c1",
    assistantId: "a1",
    title: "Title",
    systemPrompt: null,
    messages: [{ id: "n1", messages: [msg], selectIndex: 0 }],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    ...overrides,
  };
}

function mutate(fn: (c: Conversation) => void): Conversation {
  const c = conv();
  fn(c);
  return c;
}

describe("conversationNegotiationToken", () => {
  test("token is stable for identical content (byte-identical after deep clone)", () => {
    const a = conv();
    const b = JSON.parse(JSON.stringify(a)) as Conversation;
    expect(conversationNegotiationToken(a)).toBe(conversationNegotiationToken(b));
  });

  test("updateAt change -> token changes", () => {
    expect(conversationNegotiationToken(mutate((c) => { c.updateAt = 3000; })))
      .not.toBe(conversationNegotiationToken(conv()));
  });

  test("content changes with the same updateAt remain distinguishable (same-ms collision guard)", () => {
    const base = conversationNegotiationToken(conv());
    // Text length change
    expect(conversationNegotiationToken(mutate((c) => {
      (c.messages[0]!.messages[0]!.parts[0] as { text: string }).text = "Answer content is longer";
    }))).not.toBe(base);
    // Title / pin / system prompt
    expect(conversationNegotiationToken(mutate((c) => { c.title = "Renamed"; }))).not.toBe(base);
    expect(conversationNegotiationToken(mutate((c) => { c.isPinned = true; }))).not.toBe(base);
    expect(conversationNegotiationToken(mutate((c) => { c.systemPrompt = "p"; }))).not.toBe(base);
    // Structure: new part / new message version / selectIndex / new node
    expect(conversationNegotiationToken(mutate((c) => {
      c.messages[0]!.messages[0]!.parts.push({ type: "text", text: "" } as MessagePart);
    }))).not.toBe(base);
    expect(conversationNegotiationToken(mutate((c) => {
      const alt = message("ASSISTANT", [{ type: "text", text: "Another version" }]);
      alt.id = "m2";
      c.messages[0]!.messages.push(alt);
    }))).not.toBe(base);
    expect(conversationNegotiationToken(mutate((c) => {
      c.messages.push({ id: "n2", messages: [], selectIndex: 0 });
    }))).not.toBe(base);
    // Message-level fields: translation, finishedAt
    expect(conversationNegotiationToken(mutate((c) => {
      c.messages[0]!.messages[0]!.translation = "translated";
    }))).not.toBe(base);
    expect(conversationNegotiationToken(mutate((c) => {
      c.messages[0]!.messages[0]!.finishedAt = null;
    }))).not.toBe(base);
  });

  test("token starts with updateAt (readability/debugging)", () => {
    expect(conversationNegotiationToken(conv()).startsWith("2000:")).toBe(true);
  });
});
