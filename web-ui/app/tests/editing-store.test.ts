// editing-store tests: editing bindings are keyed by conversation ID and survive tab/conversation switches.
import { beforeEach, describe, expect, test } from "bun:test";

import {
  useEditingStore,
  type EditingSession,
} from "~/stores/editing-store";

function session(messageId: string): EditingSession {
  return {
    messageId,
    sourceParts: [{ type: "text", text: "original text" }],
    textPartIndex: 0,
  };
}

const store = () => useEditingStore.getState();

beforeEach(() => {
  useEditingStore.setState({ byConversation: {} });
});

describe("editing bindings keyed by conversation", () => {
  test("beginEdit stores per-conversation binding without cross-talk", () => {
    store().beginEdit("c1", session("m1"));
    store().beginEdit("c2", session("m2"));
    expect(store().byConversation["c1"]?.messageId).toBe("m1");
    expect(store().byConversation["c2"]?.messageId).toBe("m2");
  });

  test("endEdit clears only the target conversation, preserving others", () => {
    store().beginEdit("c1", session("m1"));
    store().beginEdit("c2", session("m2"));
    store().endEdit("c1");
    expect(store().byConversation["c1"]).toBeUndefined();
    expect(store().byConversation["c2"]?.messageId).toBe("m2");
  });

  test("endEdit is idempotent when no binding exists", () => {
    expect(() => store().endEdit("cX")).not.toThrow();
    expect(store().byConversation).toEqual({});
  });

  test("endEditMany removes multiple bindings on conversation deletion", () => {
    store().beginEdit("c1", session("m1"));
    store().beginEdit("c3", session("m3"));
    store().endEditMany(["c1", "c2", "c3"]);
    expect(store().byConversation).toEqual({});
  });

  test("selector returns null for missing or unknown conversation", () => {
    store().beginEdit("c1", session("m1"));
    const select = useEditingStore.getState().byConversation;
    // Matches useConversationEditingSession fallback and hit branches
    const pick = (id: string | null) => (id ? (select[id] ?? null) : null);
    expect(pick(null)).toBeNull();
    expect(pick("c1")?.messageId).toBe("m1");
    expect(pick("cX")).toBeNull();
  });
});
