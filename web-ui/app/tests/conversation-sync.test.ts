// applyNodeUpdate behavior contract (FE-P1-3): core data path for streaming rendering,
// pinning all semantics of how SSE node_update frames merge into the current conversation snapshot.
import { describe, expect, test } from "bun:test";

import type { ConversationDto, ConversationNodesPageDto, ConversationNodeUpdateEventDto, ConversationTextDeltaEventDto, MessageNodeDto } from "~/types";
import { applyNodeUpdate, applyTextDelta, mergeConversationSnapshot, prependOlderNodes, replaceNodesRange } from "~/lib/conversation-sync";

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

function conversation(nodes: MessageNodeDto[]): ConversationDto {
  return {
    id: "c1",
    assistantId: "a1",
    systemPrompt: null,
    title: "Title",
    messages: nodes,
    chatSuggestions: [],
    isPinned: false,
    createAt: 1,
    updateAt: 1,
    isGenerating: false,
  };
}

function event(overrides: Partial<ConversationNodeUpdateEventDto>): ConversationNodeUpdateEventDto {
  return {
    type: "node_update",
    seq: 100,
    conversationId: "c1",
    nodeId: "n1",
    nodeIndex: 0,
    node: node("n1", "updated"),
    stamp: "s-new",
    updateAt: 200,
    isGenerating: true,
    serverTime: 300,
    ...overrides,
  };
}

describe("applyNodeUpdate", () => {
  test("returns original reference for events from another conversation", () => {
    const conv = conversation([node("n1", "old")]);
    expect(applyNodeUpdate(conv, event({ conversationId: "other" }))).toBe(conv);
  });

  test("replaces by nodeId match and adopts event updateAt/isGenerating", () => {
    const conv = conversation([node("n1", "old"), node("n2", "keep")]);
    const next = applyNodeUpdate(conv, event({}));
    expect(next).not.toBe(conv);
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "updated" }]);
    expect(next.messages[1]).toBe(conv.messages[1]!);
    expect(next.updateAt).toBe(200);
    expect(next.isGenerating).toBe(true);
    // Original snapshot is not mutated (React state immutability contract)
    expect(conv.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "old" }]);
  });

  test("prefers nodeId over nodeIndex when server index drifts from local", () => {
    const conv = conversation([node("n1", "one"), node("n2", "two")]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n2", nodeIndex: 0, node: node("n2", "new-two") }));
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "one" }]);
    expect(next.messages[1]!.messages[0]!.parts).toEqual([{ type: "text", text: "new-two" }]);
  });

  test("falls back to nodeIndex replacement when nodeId is not found", () => {
    const conv = conversation([node("n1", "one"), node("n2", "two")]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n9", nodeIndex: 1, node: node("n9", "replace-two") }));
    expect(next.messages).toHaveLength(2);
    expect(next.messages[1]!.id).toBe("n9");
  });

  test("appends when nodeIndex equals current length (first frame of new reply)", () => {
    const conv = conversation([node("n1", "one")]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n2", nodeIndex: 1, node: node("n2", "new-node") }));
    expect(next.messages).toHaveLength(2);
    expect(next.messages[1]!.id).toBe("n2");
  });

  test("appends when nodeIndex exceeds current length (out-of-order frames do not drop content)", () => {
    const conv = conversation([node("n1", "one")]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n3", nodeIndex: 5, node: node("n3", "jump") }));
    expect(next.messages).toHaveLength(2);
    expect(next.messages[1]!.id).toBe("n3");
  });

  test("returns original reference when nodeId misses and nodeIndex is negative", () => {
    const conv = conversation([node("n1", "one")]);
    expect(applyNodeUpdate(conv, event({ nodeId: "n9", nodeIndex: -1 }))).toBe(conv);
  });
});

function deltaEvent(overrides: Partial<ConversationTextDeltaEventDto>): ConversationTextDeltaEventDto {
  return {
    type: "text_delta",
    seq: 100,
    conversationId: "c1",
    nodeId: "n1",
    messageId: "n1-m",
    deltas: [{ partIndex: 0, baseLen: 1, text: "delta" }],
    updateAt: 200,
    isGenerating: true,
    serverTime: 300,
    ...overrides,
  };
}

describe("applyTextDelta (Topic 2 H-b)", () => {
  test("returns original reference for events from another conversation", () => {
    const conv = conversation([node("n1", "old")]);
    expect(applyTextDelta(conv, deltaEvent({ conversationId: "other" }))).toBe(conv);
  });

  test("appends text: updates target part while untouched nodes keep reference identity", () => {
    const conv = conversation([node("n1", "a"), node("n2", "keep")]);
    const next = applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 1, text: "bcd" }] }));
    if (next === "resync") throw new Error("unexpected resync");
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "abcd" }]);
    expect(next.messages[1]).toBe(conv.messages[1]!);
    expect(next.updateAt).toBe(200);
    expect(next.isGenerating).toBe(true);
    expect(conv.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "a" }]);
  });

  test("appends reasoning part to reasoning field", () => {
    const base = node("n1", "x");
    base.messages[0]!.parts = [{ type: "reasoning", reasoning: "t" }];
    const conv = conversation([base]);
    const next = applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 1, text: "hink" }] }));
    if (next === "resync") throw new Error("unexpected resync");
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "reasoning", reasoning: "think" }]);
  });

  test("appends single text output on tool part (M2-2 bash streaming)", () => {
    const base = node("n1", "x");
    base.messages[0]!.parts = [{
      type: "tool", toolCallId: "c1", toolName: "bash", input: {},
      output: [{ type: "text", text: "first\n" }], approvalState: { type: "auto" },
    }];
    const conv = conversation([base]);
    const next = applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 6, text: "second\n" }] }));
    if (next === "resync") throw new Error("unexpected resync");
    const part = next.messages[0]!.messages[0]!.parts[0] as { output: [{ text: string }] };
    expect(part.output[0].text).toBe("first\nsecond\n");
  });

  test("returns resync for multi-entry tool part output (non-incremental shape)", () => {
    const base = node("n1", "x");
    base.messages[0]!.parts = [{
      type: "tool", toolCallId: "c1", toolName: "bash", input: {},
      output: [{ type: "text", text: "a" }, { type: "text", text: "b" }], approvalState: { type: "auto" },
    }];
    const conv = conversation([base]);
    expect(applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 1, text: "x" }] }))).toBe("resync");
  });

  test("tolerates snapshot overlap: appends only the missing suffix (idempotent)", () => {
    const conv = conversation([node("n1", "ab")]);
    const evt = deltaEvent({ deltas: [{ partIndex: 0, baseLen: 1, text: "bcd" }] });
    const next = applyTextDelta(conv, evt);
    if (next === "resync") throw new Error("unexpected resync");
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "abcd" }]);
    const replay = applyTextDelta(next, evt);
    if (replay === "resync") throw new Error("unexpected resync");
    expect(replay.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "abcd" }]);
  });

  test("returns resync when local text is shorter than baseLen (dropped frame gap)", () => {
    const conv = conversation([node("n1", "")]);
    expect(applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 5, text: "tail" }] }))).toBe("resync");
  });

  test("returns resync when local text is longer than baseLen+text (diverged)", () => {
    const conv = conversation([node("n1", "very long local content")]);
    expect(applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 0, text: "x" }] }))).toBe("resync");
  });

  test("returns resync when node/message/part lookup fails", () => {
    const conv = conversation([node("n1", "x")]);
    expect(applyTextDelta(conv, deltaEvent({ nodeId: "n9" }))).toBe("resync");
    expect(applyTextDelta(conv, deltaEvent({ messageId: "m9" }))).toBe("resync");
    expect(applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 3, baseLen: 0, text: "x" }] }))).toBe("resync");
  });

  test("returns resync when target part is not text/reasoning", () => {
    const base = node("n1", "x");
    base.messages[0]!.parts = [{ type: "image", url: "u" } as never];
    const conv = conversation([base]);
    expect(applyTextDelta(conv, deltaEvent({ deltas: [{ partIndex: 0, baseLen: 0, text: "x" }] }))).toBe("resync");
  });
});

// ===== I-2 (Topic 2) Windowing =====

/** Windowed conversation: messages is the loaded suffix [offset, offset+nodes.length), stamps covers all nodes. */
function windowed(
  nodes: MessageNodeDto[],
  offset: number,
  stamps: string[],
  overrides: Partial<ConversationDto> = {},
): ConversationDto {
  return { ...conversation(nodes), nodesOffset: offset, nodeStamps: stamps, ...overrides };
}

describe("applyNodeUpdate (windowed, I-2)", () => {
  test("updates manifest stamp at absolute position on nodeId hit", () => {
    const conv = windowed([node("n2", "two"), node("n3", "three")], 2, ["a", "b", "c", "d"]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n3", nodeIndex: 3, stamp: "d2", node: node("n3", "new-three") }));
    expect(next.nodeStamps).toEqual(["a", "b", "c", "d2"]);
    expect(next.messages[1]!.messages[0]!.parts).toEqual([{ type: "text", text: "new-three" }]);
  });

  test("unloaded node below window: updates manifest stamp and metadata without materializing node", () => {
    const conv = windowed([node("n2", "two"), node("n3", "three")], 2, ["a", "b", "c", "d"]);
    const next = applyNodeUpdate(conv, event({ nodeId: "n0", nodeIndex: 0, stamp: "a2", node: node("n0", "translated") }));
    expect(next.messages).toBe(conv.messages); // messages array reference unchanged
    expect(next.nodeStamps).toEqual(["a2", "b", "c", "d"]);
    expect(next.updateAt).toBe(200);
    expect(next.isGenerating).toBe(true);
  });

  test("nodeIndex is absolute: translates by offset for replace/append", () => {
    const conv = windowed([node("n2", "two"), node("n3", "three")], 2, ["a", "b", "c", "d"]);
    const replaced = applyNodeUpdate(conv, event({ nodeId: "n9", nodeIndex: 2, stamp: "c2", node: node("n9", "replace-two") }));
    expect(replaced.messages[0]!.id).toBe("n9");
    expect(replaced.nodeStamps).toEqual(["a", "b", "c2", "d"]);
    const appended = applyNodeUpdate(conv, event({ nodeId: "n4", nodeIndex: 4, stamp: "e", node: node("n4", "new-reply") }));
    expect(appended.messages.map((n) => n.id)).toEqual(["n2", "n3", "n4"]);
    expect(appended.nodeStamps).toEqual(["a", "b", "c", "d", "e"]);
  });
});

describe("mergeConversationSnapshot (I-2 + bug1 prefix retention)", () => {
  test("adopts full snapshot (offset 0/omitted) as-is", () => {
    const existing = conversation([node("n1", "old")]);
    const incoming = conversation([node("n1", "new")]);
    expect(mergeConversationSnapshot(existing, incoming).detail).toBe(incoming);
    const full = { ...incoming, nodesOffset: 0, nodeStamps: ["a"] };
    expect(mergeConversationSnapshot(existing, full).detail).toBe(full);
  });

  test("retains loaded prefix with matching stamps (preserving identity) without raising offset", () => {
    const existing = windowed(
      [node("n1", "one"), node("n2", "two"), node("n3", "three"), node("n4", "four")],
      1,
      ["s0", "s1", "s2", "s3", "s4"],
    );
    const incoming = windowed([node("n3", "three-new"), node("n4", "four-new")], 3, ["s0", "s1", "s2", "s3", "s4"]);
    const { detail: merged, staleRange } = mergeConversationSnapshot(existing, incoming);
    expect(staleRange).toBeNull();
    expect(merged.nodesOffset).toBe(1);
    expect(merged.messages.map((n) => n.id)).toEqual(["n1", "n2", "n3", "n4"]);
    // Retained prefix keeps object identity; window uses incoming snapshot
    expect(merged.messages[0]).toBe(existing.messages[0]!);
    expect(merged.messages[1]).toBe(existing.messages[1]!);
    expect(merged.messages[2]).toBe(incoming.messages[0]!);
    expect(merged.nodeStamps).toBe(incoming.nodeStamps);
  });

  test("does not drop stamp-mismatched prefix: keeps old content and local stamps, reports stale range to caller", () => {
    const existing = windowed(
      [node("n0", "zero"), node("n1", "one"), node("n2", "two"), node("n3", "three")],
      0,
      ["s0", "s1-old", "s2", "s3"],
    );
    const incoming = windowed([node("n3", "three-new")], 3, ["s0", "s1-new", "s2", "s3"]);
    const { detail: merged, staleRange } = mergeConversationSnapshot(existing, incoming);
    // n2 matches; n1 stamp differs -> [0,2) is stale but kept, offset unchanged (avoids Virtuoso firstItemIndex increase)
    expect(merged.nodesOffset).toBe(0);
    expect(merged.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2", "n3"]);
    expect(merged.messages[3]).toBe(incoming.messages[0]!);
    // Stale range keeps local old stamps (reflecting local version so subsequent merges still detect staleness)
    expect(merged.nodeStamps).toEqual(["s0", "s1-old", "s2", "s3"]);
    expect(staleRange).toEqual({ from: 0, to: 2 });
  });

  test("marks entire prefix stale and retains it on structural drift (e.g. node deletion)", () => {
    const existing = windowed(
      [node("n0", "zero"), node("n1", "one"), node("n2", "two")],
      0,
      ["s0", "s1", "s2"],
    );
    // Server deleted a node: manifest shifted, all stamps mismatch
    const incoming = windowed([node("n2", "two")], 1, ["s0-x", "s2-x"]);
    const { detail: merged, staleRange } = mergeConversationSnapshot(existing, incoming);
    expect(merged.nodesOffset).toBe(0);
    expect(merged.messages.map((n) => n.id)).toEqual(["n0", "n2"]);
    expect(merged.nodeStamps).toEqual(["s0", "s2-x"]);
    expect(staleRange).toEqual({ from: 0, to: 1 });
  });

  test("adopts incoming snapshot as-is when local loaded range has a gap before new window", () => {
    const existing = windowed([node("n0", "zero"), node("n1", "one")], 0, ["s0", "s1"]);
    // Many nodes appended while away; new window starts at abs 5, leaving a gap after local [0,2)
    const incoming = windowed([node("n5", "five")], 5, ["s0", "s1", "s2", "s3", "s4", "s5"]);
    const result = mergeConversationSnapshot(existing, incoming);
    expect(result.detail).toBe(incoming);
    expect(result.staleRange).toBeNull();
  });

  test("adopts incoming snapshot as-is when local has no manifest (legacy cache shape)", () => {
    const existing = conversation([node("n1", "one"), node("n2", "two")]);
    const incoming = windowed([node("n2", "two")], 1, ["s0", "s1"]);
    expect(mergeConversationSnapshot(existing, incoming).detail).toBe(incoming);
  });
});

describe("replaceNodesRange (bug1 stale prefix repair)", () => {
  function page(nodes: MessageNodeDto[], offset: number, stamps: string[]): ConversationNodesPageDto {
    return { nodes, stamps, offset, updateAt: 500 };
  }

  test("replaces nodes and manifest stamps in-place for aligned slice, keeping length and offset", () => {
    const conv = windowed(
      [node("n0", "old-zero"), node("n1", "old-one"), node("n2", "two")],
      1,
      ["s0", "s1-old", "s2-old", "s3"],
    );
    const next = replaceNodesRange(conv, page([node("n0", "new-zero"), node("n1", "new-one")], 1, ["s1-new", "s2-new"]));
    expect(next).not.toBe("stale");
    if (next === "stale") return;
    expect(next.nodesOffset).toBe(1);
    expect(next.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);
    expect(next.messages[0]!.messages[0]!.parts).toEqual([{ type: "text", text: "new-zero" }]);
    expect(next.messages[2]).toBe(conv.messages[2]!); // nodes outside range keep identity
    expect(next.nodeStamps).toEqual(["s0", "s1-new", "s2-new", "s3"]);
  });

  test("rejects slice as stale when out of loaded window bounds or empty", () => {
    const conv = windowed([node("n1", "one"), node("n2", "two")], 1, ["s0", "s1", "s2"]);
    expect(replaceNodesRange(conv, page([node("n0", "zero"), node("n1", "one")], 0, ["s0", "s1"]))).toBe("stale");
    expect(replaceNodesRange(conv, page([node("n2", "two"), node("n3", "three")], 2, ["s2", "s3"]))).toBe("stale");
    expect(replaceNodesRange(conv, page([], 1, []))).toBe("stale");
  });
});

describe("prependOlderNodes(I-2)", () => {
  function page(nodes: MessageNodeDto[], offset: number, stamps: string[]): ConversationNodesPageDto {
    return { nodes, stamps, offset, updateAt: 500 };
  }

  test("prepends adjacent prefix: shifts offset back and overwrites manifest stamps", () => {
    const conv = windowed([node("n2", "two"), node("n3", "three")], 2, ["a", "b", "c", "d"]);
    const next = prependOlderNodes(conv, page([node("n0", "zero"), node("n1", "one")], 0, ["a2", "b2"]));
    expect(next).not.toBe("stale");
    if (next === "stale") return;
    expect(next.nodesOffset).toBe(0);
    expect(next.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2", "n3"]);
    expect(next.nodeStamps).toEqual(["a2", "b2", "c", "d"]);
    // Already-loaded nodes keep identity
    expect(next.messages[2]).toBe(conv.messages[0]!);
  });

  test("returns stale when not adjacent to current window (state advanced during fetch)", () => {
    const conv = windowed([node("n2", "two")], 2, ["a", "b", "c"]);
    expect(prependOlderNodes(conv, page([node("n0", "zero")], 0, ["a2"]))).toBe("stale");
  });

  test("returns stale when already at start (offset 0)", () => {
    const conv = conversation([node("n0", "zero")]);
    expect(prependOlderNodes(conv, page([node("nx", "x")], 0, ["s"]))).toBe("stale");
  });
});
