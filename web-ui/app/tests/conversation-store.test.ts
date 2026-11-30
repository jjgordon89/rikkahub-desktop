// conversation-store behavior contracts: entries as cache + fine-grained writes.
// Covers reference isolation, LRU eviction & retain exemption, node_update no_detail,
// and monotonic updateAt guard for polling snapshots.
import { beforeEach, describe, expect, test } from "bun:test";

import type { ConversationDto, ConversationNodeUpdateEventDto, MessageNodeDto } from "~/types";
import {
  applyConversationNodesPage,
  applyConversationNodeUpdate,
  applyConversationSnapshot,
  applyPolledConversationSnapshot,
  evictConversations,
  releaseConversationEntry,
  resetConversationStoreForTest,
  retainConversationEntry,
  setConversationError,
  setConversationSubscribing,
  useConversationStore,
} from "~/stores/conversation-store";

function node(id: string, text: string): MessageNodeDto {
  return {
    id,
    selectIndex: 0,
    messages: [
      {
        id: `${id}-m`,
        role: "ASSISTANT",
        parts: [{ type: "text", text }],
        annotations: [],
        createdAt: "2026-07-24T00:00:00",
        finishedAt: null,
        modelId: null,
        usage: null,
        translation: null,
      },
    ],
  };
}

function conversation(id: string, overrides: Partial<ConversationDto> = {}): ConversationDto {
  return {
    id,
    assistantId: "a1",
    systemPrompt: null,
    title: `Title-${id}`,
    messages: [node(`${id}-n1`, "content")],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1,
    updateAt: 100,
    isGenerating: false,
    ...overrides,
  };
}

function nodeUpdate(
  conversationId: string,
  overrides: Partial<ConversationNodeUpdateEventDto> = {},
): ConversationNodeUpdateEventDto {
  return {
    type: "node_update",
    stamp: "s1",
    seq: 1,
    conversationId,
    nodeId: `${conversationId}-n1`,
    nodeIndex: 0,
    node: node(`${conversationId}-n1`, "updated"),
    updateAt: 200,
    isGenerating: true,
    serverTime: 300,
    ...overrides,
  };
}

const entries = () => useConversationStore.getState().entries;

beforeEach(() => {
  resetConversationStoreForTest();
});

describe("reference isolation (fine-grained subscriptions)", () => {
  test("writing conversation A does not change entry reference of B", () => {
    applyConversationSnapshot(conversation("a"));
    applyConversationSnapshot(conversation("b"));
    const entryB = entries()["b"];
    applyConversationNodeUpdate(nodeUpdate("a"));
    expect(entries()["b"]).toBe(entryB!);
    expect(entries()["a"]!.detail!.updateAt).toBe(200);
  });

  test("scalar fields remain stable during streaming deltas", () => {
    applyConversationSnapshot(conversation("a", { chatSuggestions: ["s1"] }));
    const before = entries()["a"]!.detail!;
    applyConversationNodeUpdate(nodeUpdate("a"));
    const after = entries()["a"]!.detail!;
    expect(after.assistantId).toBe(before.assistantId);
    expect(after.title).toBe(before.title);
    expect(after.systemPrompt).toBe(before.systemPrompt);
    // chatSuggestions reference is preserved across applyNodeUpdate
    expect(after.chatSuggestions).toBe(before.chatSuggestions);
  });
});

describe("applyNodeUpdate", () => {
  test("returns no_detail and creates no entry when snapshot is missing", () => {
    expect(applyConversationNodeUpdate(nodeUpdate("ghost"))).toBe("no_detail");
    expect(entries()["ghost"]).toBeUndefined();
  });

  test("applies delta and clears subscribing/error on hit", () => {
    applyConversationSnapshot(conversation("a"));
    setConversationSubscribing("a", true);
    setConversationError("a", "temporary error");
    expect(applyConversationNodeUpdate(nodeUpdate("a"))).toBe("applied");
    const entry = entries()["a"]!;
    expect(entry.subscribing).toBe(false);
    expect(entry.error).toBeNull();
    expect(entry.detail!.isGenerating).toBe(true);
  });
});

describe("polling snapshot monotonic guard", () => {
  test("rejects polling snapshot with older updateAt", () => {
    applyConversationSnapshot(conversation("a", { updateAt: 500 }));
    const before = entries()["a"];
    expect(applyPolledConversationSnapshot(conversation("a", { updateAt: 400 }))).toBe(false);
    expect(entries()["a"]).toBe(before!);
  });

  test("accepts polling snapshot with equal or newer updateAt", () => {
    applyConversationSnapshot(conversation("a", { updateAt: 500 }));
    expect(applyPolledConversationSnapshot(conversation("a", { updateAt: 500 }))).toBe(true);
    expect(applyPolledConversationSnapshot(conversation("a", { updateAt: 600 }))).toBe(true);
    expect(entries()["a"]!.detail!.updateAt).toBe(600);
  });

  test("accepts polling snapshot when no entry exists yet", () => {
    expect(applyPolledConversationSnapshot(conversation("a"))).toBe(true);
    expect(entries()["a"]!.detail).not.toBeNull();
  });
});

describe("LRU eviction and retain exemption", () => {
  test("evicts least-recently-used unretained entry beyond 20", () => {
    for (let i = 0; i < 21; i += 1) applyConversationSnapshot(conversation(`c${i}`));
    expect(Object.keys(entries())).toHaveLength(20);
    expect(entries()["c0"]).toBeUndefined();
    expect(entries()["c20"]).toBeDefined();
  });

  test("writing promotes entry so recently updated entries are not evicted", () => {
    for (let i = 0; i < 20; i += 1) applyConversationSnapshot(conversation(`c${i}`));
    applyConversationNodeUpdate(nodeUpdate("c0"));
    applyConversationSnapshot(conversation("c20"));
    expect(entries()["c0"]).toBeDefined();
    expect(entries()["c1"]).toBeUndefined();
  });

  test("retained entries are exempt from eviction until released", () => {
    retainConversationEntry("pinned");
    applyConversationSnapshot(conversation("pinned"));
    for (let i = 0; i < 21; i += 1) applyConversationSnapshot(conversation(`c${i}`));
    expect(entries()["pinned"]).toBeDefined();
    // 20 entries besides pinned: c0 is evicted
    expect(entries()["c0"]).toBeUndefined();
    releaseConversationEntry("pinned");
    // After release, pinned is the oldest unretained entry and gets evicted
    expect(entries()["pinned"]).toBeUndefined();
  });

  test("reference-counts multiple retains until all are released", () => {
    retainConversationEntry("p");
    retainConversationEntry("p");
    applyConversationSnapshot(conversation("p"));
    releaseConversationEntry("p");
    for (let i = 0; i < 21; i += 1) applyConversationSnapshot(conversation(`c${i}`));
    expect(entries()["p"]).toBeDefined();
    releaseConversationEntry("p");
    expect(entries()["p"]).toBeUndefined();
  });
});

describe("evict", () => {
  test("evicts specified id; missing id is a no-op", () => {
    applyConversationSnapshot(conversation("a"));
    applyConversationSnapshot(conversation("b"));
    const before = entries();
    evictConversations(["ghost"]);
    expect(entries()).toBe(before);
    evictConversations(["a"]);
    expect(entries()["a"]).toBeUndefined();
    expect(entries()["b"]).toBeDefined();
  });

  test("explicitly evicts even retained entries", () => {
    retainConversationEntry("a");
    applyConversationSnapshot(conversation("a"));
    evictConversations(["a"]);
    expect(entries()["a"]).toBeUndefined();
    // A racing snapshot after eviction rebuilds the entry and evicts normally once released
    applyConversationSnapshot(conversation("a"));
    releaseConversationEntry("a");
    expect(entries()["a"]).toBeDefined();
  });
});

describe("subscribing / error flags", () => {
  test("does not create new state when value is unchanged", () => {
    applyConversationSnapshot(conversation("a"));
    const before = entries();
    setConversationSubscribing("a", false);
    setConversationError("a", null);
    expect(entries()).toBe(before);
  });

  test("creates skeleton entry when setting flag before snapshot arrives", () => {
    setConversationSubscribing("a", true);
    expect(entries()["a"]).toEqual({ detail: null, subscribing: true, error: null });
  });
});

describe("windowed snapshots and history paging", () => {
  test("merges windowed snapshot with locally loaded prefix", () => {
    applyConversationSnapshot(
      conversation("c1", {
        messages: [node("n0", "zero"), node("n1", "one"), node("n2", "two")],
        nodesOffset: 0,
        nodeStamps: ["s0", "s1", "s2"],
      }),
    );
    const kept = entries()["c1"]!.detail!.messages[0];
    applyConversationSnapshot(
      conversation("c1", {
        messages: [node("n2", "two-new"), node("n3", "three")],
        nodesOffset: 2,
        nodeStamps: ["s0", "s1", "s2x", "s3"],
        updateAt: 200,
      }),
    );
    const detail = entries()["c1"]!.detail!;
    expect(detail.nodesOffset).toBe(0);
    expect(detail.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2", "n3"]);
    expect(detail.messages[0]).toBe(kept!);
  });

  test("prependHistoryPage: applied / stale / no_detail", () => {
    expect(
      applyConversationNodesPage("c9", { nodes: [node("x", "x")], stamps: ["s"], offset: 0, updateAt: 1 }),
    ).toBe("no_detail");

    applyConversationSnapshot(
      conversation("c1", {
        messages: [node("n2", "two")],
        nodesOffset: 2,
        nodeStamps: ["s0", "s1", "s2"],
      }),
    );
    expect(
      applyConversationNodesPage("c1", {
        nodes: [node("n0", "zero"), node("n1", "one")],
        stamps: ["s0", "s1"],
        offset: 0,
        updateAt: 1,
      }),
    ).toBe("applied");
    const detail = entries()["c1"]!.detail!;
    expect(detail.nodesOffset).toBe(0);
    expect(detail.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);

    // Prepending past the start -> stale
    expect(
      applyConversationNodesPage("c1", { nodes: [node("nx", "x")], stamps: ["s"], offset: 0, updateAt: 1 }),
    ).toBe("stale");
  });
});
