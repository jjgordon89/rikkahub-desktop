// Tests for forkConversationTitle numbering and non-stacking suffix behavior.
import { describe, expect, test } from "bun:test";

import { forkConversationTitle } from "./fork-title";

describe("forkConversationTitle", () => {
  test("appends (1) when no suffix exists, or first free number", () => {
    expect(forkConversationTitle("Chat", new Set())).toBe("Chat(1)");
    expect(forkConversationTitle("Chat", new Set(["Chat(1)"]))).toBe("Chat(2)");
    expect(forkConversationTitle("Chat", new Set(["Chat(1)", "Chat(2)"]))).toBe("Chat(3)");
    // Picks lowest free gap (2) rather than max+1 (4).
    expect(forkConversationTitle("Chat", new Set(["Chat(1)", "Chat(3)"]))).toBe("Chat(2)");
  });

  test("strips existing (N) suffix instead of stacking", () => {
    expect(forkConversationTitle("Chat(1)", new Set())).toBe("Chat(2)");
    expect(forkConversationTitle("Chat(1)", new Set(["Chat(2)", "Chat(3)"]))).toBe("Chat(4)");
  });

  test("does not strip non-numeric parenthetical suffixes like Chat(abc)", () => {
    expect(forkConversationTitle("Chat(abc)", new Set())).toBe("Chat(abc)(1)");
  });

  test("avoids collisions across existing titles", () => {
    expect(forkConversationTitle("Meeting Notes", new Set(["Meeting Notes(1)", "Meeting Notes(2)"]))).toBe("Meeting Notes(3)");
  });

  test("uses Fork as base when title is empty", () => {
    expect(forkConversationTitle("", new Set())).toBe("Fork(1)");
    expect(forkConversationTitle("   ", new Set(["Fork(1)"]))).toBe("Fork(2)");
  });

  test("normalizes whitespace before suffix without producing 'Chat (1)'", () => {
    expect(forkConversationTitle("Chat ", new Set())).toBe("Chat(1)");
    expect(forkConversationTitle("Chat (2)", new Set())).toBe("Chat(3)");
  });
});
