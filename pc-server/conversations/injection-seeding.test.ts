// A1 regression (Topic 9): new conversations for assistants with conversation-level injection bindings
// must seed their initial active sets from the assistant defaults.
import { describe, expect, test } from "bun:test";

import type { Assistant, Conversation, JsonValue } from "../foundation/types";
import { activePromptInjections } from "../assistants";
import { getStringArray } from "../foundation/utils";
import { seedConversationInjectionBinding } from "./helpers";

function assistant(overrides: Record<string, unknown>): Assistant {
  return { id: "a1", name: "Assistant", ...overrides } as unknown as Assistant;
}

function freshConversation(): Conversation {
  return {
    id: "c1",
    assistantId: "a1",
    systemPrompt: null,
    title: "",
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1,
    updateAt: 1,
  } as unknown as Conversation;
}

// Override construction matching conversation-encoding.ts activePromptInjections.
function overrideOf(conversation: Conversation) {
  return {
    modeInjectionIds: getStringArray(conversation.modeInjectionIds),
    lorebookIds: getStringArray(conversation.lorebookIds),
  };
}

const MODE_INJECTIONS: JsonValue[] = [
  { id: "m1", enabled: true, content: "Injected content", position: "after_system_prompt" },
];

describe("seedConversationInjectionBinding", () => {
  test("when enabled: copies both id sets from assistant (including empty sets)", () => {
    const conv = freshConversation();
    seedConversationInjectionBinding(
      conv,
      assistant({ allowConversationPromptInjection: true, modeInjectionIds: ["m1"], lorebookIds: [] }),
    );
    expect(conv.modeInjectionIds).toEqual(["m1"]);
    expect(conv.lorebookIds).toEqual([]);
  });

  test("when disabled: omits conversation-level fields", () => {
    const conv = freshConversation();
    seedConversationInjectionBinding(conv, assistant({ allowConversationPromptInjection: false, modeInjectionIds: ["m1"] }));
    expect(conv.modeInjectionIds).toBeUndefined();
    expect(conv.lorebookIds).toBeUndefined();
  });
});

describe("effective semantics after seeding (e2e)", () => {
  const flagged = assistant({ allowConversationPromptInjection: true, modeInjectionIds: ["m1"], lorebookIds: [] });

  test("unseeded conversation: empty override replaces assistant defaults -> zero injections", () => {
    const conv = freshConversation();
    const active = activePromptInjections(flagged, [], [], MODE_INJECTIONS, overrideOf(conv));
    expect(active).toHaveLength(0);
  });

  test("seeded conversation: assistant selections take effect in new conversation", () => {
    const conv = freshConversation();
    seedConversationInjectionBinding(conv, flagged);
    const active = activePromptInjections(flagged, [], [], MODE_INJECTIONS, overrideOf(conv));
    expect(active.map((item) => item.id)).toEqual(["m1"]);
  });
});
