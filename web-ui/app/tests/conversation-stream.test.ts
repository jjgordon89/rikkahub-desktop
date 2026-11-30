// conversation-stream behavior contract (Topic 1 Group D): ref-counted lifecycle + metadata bridge gate.
// Drives scripted transport via test injection seam without mocking global modules (avoids polluting other tests).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { ApiError, type sse } from "~/services/api";
import type { ConversationDto, MessageNodeDto } from "~/types";
import {
  resetConversationStoreForTest,
  useConversationStore,
} from "~/stores/conversation-store";
import {
  acquireConversationStream,
  ensureFullConversationDetail,
  installConversationStreamTestSeam,
  loadOlderConversationNodes,
  onConversationSummaryChange,
  resetConversationStreamForTest,
  setConversationStreamAttention,
  shouldBroadcastConversationSummary,
  type ConversationStreamEvent,
  type ConversationSummaryUpdate,
} from "~/stores/conversation-stream";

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
    messages: [node(`${id}-n1`, "hi")],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1,
    updateAt: 100,
    isGenerating: false,
    ...overrides,
  };
}

interface FakeStream {
  url: string;
  signal: AbortSignal | undefined;
  emit: (event: string, data: ConversationStreamEvent) => void;
  fail: (error: Error) => void;
}

let streams: FakeStream[] = [];

const fakeTransport = ((url, callbacks, options) => {
  streams.push({
    url,
    signal: options?.signal,
    emit: (event, data) => callbacks.onMessage({ event, data }),
    fail: (error) => callbacks.onError?.(error),
  });
  return new Promise<void>(() => {});
}) as typeof sse;

const entries = () => useConversationStore.getState().entries;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  resetConversationStoreForTest();
  resetConversationStreamForTest();
  streams = [];
  installConversationStreamTestSeam({ transport: fakeTransport });
});

afterEach(() => {
  resetConversationStreamForTest();
});

describe("shouldBroadcastConversationSummary (metadata bridge gate)", () => {
  const base = conversation("a", { isGenerating: true });

  test("always broadcasts when no previous value (first snapshot)", () => {
    expect(shouldBroadcastConversationSummary(null, base)).toBe(true);
  });

  test("does not broadcast content-only deltas (only messages/updateAt changed) — prevents 30Hz sidebar reflow", () => {
    const next = { ...base, messages: [node("a-n1", "longer streaming content")], updateAt: 999 };
    expect(shouldBroadcastConversationSummary(base, next)).toBe(false);
  });

  test("broadcasts when title, isPinned, or isGenerating changes", () => {
    expect(shouldBroadcastConversationSummary(base, { ...base, title: "New Title" })).toBe(true);
    expect(shouldBroadcastConversationSummary(base, { ...base, isPinned: true })).toBe(true);
    expect(shouldBroadcastConversationSummary(base, { ...base, isGenerating: false })).toBe(true);
  });
});

describe("snapshot negotiation (Topic 2 I-1)", () => {
  const snapshotFrame = (updateAt: number, token: string) => ({
    type: "snapshot" as const,
    seq: 1,
    conversation: conversation("a", { updateAt }),
    serverTime: Date.now(),
    negotiationToken: token,
  });

  test("first subscribe omits token; reopening after cache hit sends token", async () => {
    const release = acquireConversationStream("a");
    expect(streams[0]!.url).toBe("conversations/a/stream");
    streams[0]!.emit("snapshot", snapshotFrame(100, "100:abc"));
    release();
    await wait(80); // Close stream; cache and token remain

    acquireConversationStream("a");
    expect(streams).toHaveLength(2);
    expect(streams[1]!.url).toBe("conversations/a/stream?token=100%3Aabc");
  });

  test("snapshot_meta hit: keeps cached detail intact and clears subscribing state", async () => {
    const release = acquireConversationStream("a");
    streams[0]!.emit("snapshot", snapshotFrame(100, "100:abc"));
    const cached = entries()["a"]!.detail;
    release();
    await wait(80);

    acquireConversationStream("a");
    expect(entries()["a"]!.subscribing).toBe(true);
    streams[1]!.emit("snapshot_meta", {
      type: "snapshot_meta",
      seq: 2,
      conversationId: "a",
      updateAt: 100,
      isGenerating: false,
      negotiationToken: "100:abc",
      serverTime: Date.now(),
    });
    expect(entries()["a"]!.subscribing).toBe(false);
    expect(entries()["a"]!.detail).toBe(cached!); // Tree not replaced
  });

  test("delta advancing updateAt invalidates token (no stale token sent)", async () => {
    const release = acquireConversationStream("a");
    setConversationStreamAttention("a"); // At bottom: deltas apply frame-by-frame
    streams[0]!.emit("snapshot", snapshotFrame(100, "100:abc"));
    streams[0]!.emit("text_delta", {
      type: "text_delta",
      seq: 2,
      conversationId: "a",
      nodeId: "a-n1",
      messageId: "a-n1-m",
      deltas: [{ partIndex: 0, baseLen: 2, text: "++" }],
      updateAt: 150,
      isGenerating: true,
      serverTime: Date.now(),
    });
    release();
    await wait(80);

    acquireConversationStream("a");
    expect(streams[1]!.url).toBe("conversations/a/stream"); // No ?token=
  });

  test("resync restart omits token (must fetch full snapshot after divergence)", async () => {
    acquireConversationStream("a");
    setConversationStreamAttention("a");
    streams[0]!.emit("snapshot", snapshotFrame(100, "100:abc"));
    streams[0]!.emit("text_delta", {
      type: "text_delta",
      seq: 2,
      conversationId: "a",
      nodeId: "a-n1",
      messageId: "a-n1-m",
      deltas: [{ partIndex: 0, baseLen: 99, text: "gap" }],
      updateAt: 150,
      isGenerating: true,
      serverTime: Date.now(),
    });
    await wait(10);
    expect(streams).toHaveLength(2);
    expect(streams[1]!.url).toBe("conversations/a/stream");
  });
});

describe("ref-counted lifecycle", () => {
  test("two acquires on same conversation share one stream; delayed close after all released", async () => {
    const release1 = acquireConversationStream("a");
    const release2 = acquireConversationStream("a");
    expect(streams).toHaveLength(1);
    expect(streams[0]!.url).toBe("conversations/a/stream");

    release1();
    await wait(80);
    expect(streams[0]!.signal?.aborted).toBe(false);

    release2();
    await wait(80);
    expect(streams[0]!.signal?.aborted).toBe(true);
  });

  test("StrictMode double-mount (immediate re-acquire after release) does not disconnect", async () => {
    const release1 = acquireConversationStream("a");
    release1();
    const release2 = acquireConversationStream("a");
    await wait(80);
    expect(streams).toHaveLength(1);
    expect(streams[0]!.signal?.aborted).toBe(false);
    release2();
    await wait(80);
    expect(streams[0]!.signal?.aborted).toBe(true);
  });

  test("release is idempotent: repeated calls on same handle do not double-decrement", async () => {
    const release1 = acquireConversationStream("a");
    const release2 = acquireConversationStream("a");
    release1();
    release1();
    await wait(80);
    expect(streams[0]!.signal?.aborted).toBe(false);
    release2();
    await wait(80);
    expect(streams[0]!.signal?.aborted).toBe(true);
  });

  test("entry returns to LRU (evictable) after close; subscribing is set while active", async () => {
    const release = acquireConversationStream("a");
    expect(entries()["a"]!.subscribing).toBe(true);
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a"),
      serverTime: Date.now(),
    });
    expect(entries()["a"]!.subscribing).toBe(false);
    release();
    await wait(80);
    // entry remains cached (zero-loading switch back), just no longer exempt from eviction
    expect(entries()["a"]!.detail).not.toBeNull();
  });
});

describe("stream event semantics", () => {
  test("snapshot applies and broadcasts; content-only node_update does not broadcast", () => {
    const updates: ConversationSummaryUpdate[] = [];
    const off = onConversationSummaryChange((update) => updates.push(update));
    acquireConversationStream("a");

    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", { isGenerating: true, updateAt: 100 }),
      serverTime: Date.now(),
    });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.isGenerating).toBe(true);

    // Streaming chunk: isGenerating stays true, only content and updateAt change — no broadcast
    streams[0]!.emit("node_update", {
      type: "node_update",
    stamp: "s1",
      seq: 2,
      conversationId: "a",
      nodeId: "a-n1",
      nodeIndex: 0,
      node: node("a-n1", "updated"),
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    expect(updates).toHaveLength(1);
    expect(entries()["a"]!.detail!.updateAt).toBe(200);

    // Generation finished frame: isGenerating flips — broadcasts with latest updateAt
    streams[0]!.emit("node_update", {
      type: "node_update",
    stamp: "s1",
      seq: 3,
      conversationId: "a",
      nodeId: "a-n1",
      nodeIndex: 0,
      node: node("a-n1", "final"),
      updateAt: 300,
      isGenerating: false,
      serverTime: Date.now(),
    });
    expect(updates).toHaveLength(2);
    expect(updates[1]!.isGenerating).toBe(false);
    expect(updates[1]!.updateAt).toBe(300);
    off();
  });

  test("node_update before snapshot (no_detail) -> restarts stream for full snapshot", async () => {
    acquireConversationStream("a");
    streams[0]!.emit("node_update", {
      type: "node_update",
    stamp: "s1",
      seq: 1,
      conversationId: "a",
      nodeId: "a-n1",
      nodeIndex: 0,
      node: node("a-n1", "delta-first"),
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    await wait(10); // Restarts after queueMicrotask
    expect(streams).toHaveLength(2);
    expect(streams[0]!.signal?.aborted).toBe(true);
    expect(streams[1]!.signal?.aborted).toBe(false);
  });

  test("text_delta applies: appends text without broadcasting summary (Topic 2 H-b)", () => {
    const updates: ConversationSummaryUpdate[] = [];
    const off = onConversationSummaryChange((update) => updates.push(update));
    acquireConversationStream("a");
    setConversationStreamAttention("a");
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", { isGenerating: true, updateAt: 100 }),
      serverTime: Date.now(),
    });
    expect(updates).toHaveLength(1);

    streams[0]!.emit("text_delta", {
      type: "text_delta",
      seq: 2,
      conversationId: "a",
      nodeId: "a-n1",
      messageId: "a-n1-m",
      deltas: [{ partIndex: 0, baseLen: 2, text: " more" }],
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    const parts = entries()["a"]!.detail!.messages[0]!.messages[0]!.parts;
    expect(parts).toEqual([{ type: "text", text: "hi more" }]);
    expect(entries()["a"]!.detail!.updateAt).toBe(200);
    expect(updates).toHaveLength(1); // Content-only deltas do not hit sidebar
    off();
  });

  test("text_delta divergence (baseLen mismatch) -> restarts stream for full snapshot", async () => {
    acquireConversationStream("a");
    setConversationStreamAttention("a");
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", { isGenerating: true }),
      serverTime: Date.now(),
    });
    streams[0]!.emit("text_delta", {
      type: "text_delta",
      seq: 2,
      conversationId: "a",
      nodeId: "a-n1",
      messageId: "a-n1-m",
      deltas: [{ partIndex: 0, baseLen: 99, text: "gap" }],
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    await wait(10);
    expect(streams).toHaveLength(2);
    expect(streams[0]!.signal?.aborted).toBe(true);
    // Local content is not polluted (resync applies no deltas)
    const parts = entries()["a"]!.detail!.messages[0]!.messages[0]!.parts;
    expect(parts).toEqual([{ type: "text", text: "hi" }]);
  });

  test("text_delta before snapshot (no_detail) -> restarts stream", async () => {
    acquireConversationStream("a");
    setConversationStreamAttention("a");
    streams[0]!.emit("text_delta", {
      type: "text_delta",
      seq: 1,
      conversationId: "a",
      nodeId: "a-n1",
      messageId: "a-n1-m",
      deltas: [{ partIndex: 0, baseLen: 0, text: "x" }],
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    await wait(10);
    expect(streams).toHaveLength(2);
    expect(streams[0]!.signal?.aborted).toBe(true);
  });
  test("404 treated as 'no conversation' (no error); other fatal 4xx enter error state", () => {
    acquireConversationStream("a");
    streams[0]!.fail(new ApiError("not found", 404));
    expect(entries()["a"]!.subscribing).toBe(false);
    expect(entries()["a"]!.error).toBeNull();

    acquireConversationStream("b");
    streams[1]!.fail(new ApiError("bad request", 400));
    expect(entries()["b"]!.subscribing).toBe(false);
    expect(entries()["b"]!.error).toBe("bad request");
  });

  test("late frames from old connection are dropped after restart", async () => {
    acquireConversationStream("a");
    const first = streams[0]!;
    first.emit("node_update", {
      type: "node_update",
    stamp: "s1",
      seq: 1,
      conversationId: "a",
      nodeId: "a-n1",
      nodeIndex: 0,
      node: node("a-n1", "trigger-restart"),
      updateAt: 200,
      isGenerating: true,
      serverTime: Date.now(),
    });
    await wait(10);
    // Old connection emits another snapshot: must be dropped (controller rotated)
    first.emit("snapshot", {
      type: "snapshot",
      seq: 2,
      conversation: conversation("a", { title: "Late Snapshot" }),
      serverTime: Date.now(),
    });
    expect(entries()["a"]?.detail ?? null).toBeNull();
  });
});

describe("streaming delta attention pacing (batching when scrolled away / backgrounded)", () => {
  const delta = (seq: number, baseLen: number, textDelta: string) => ({
    type: "text_delta" as const,
    seq,
    conversationId: "a",
    nodeId: "a-n1",
    messageId: "a-n1-m",
    deltas: [{ partIndex: 0, baseLen, text: textDelta }],
    updateAt: 100 + seq,
    isGenerating: true,
    serverTime: Date.now(),
  });
  const openWithSnapshot = () => {
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", { isGenerating: true, updateAt: 100 }),
      serverTime: Date.now(),
    });
  };
  const text = () =>
    (entries()["a"]!.detail!.messages[0]!.messages[0]!.parts[0] as { text: string }).text;

  test("no one at bottom: deltas are batched and flushed in order on timer", async () => {
    openWithSnapshot();
    streams[0]!.emit("text_delta", delta(2, 2, "AA"));
    streams[0]!.emit("text_delta", delta(3, 4, "BB"));
    expect(text()).toBe("hi"); // Batching, not yet applied
    await wait(320);
    expect(text()).toBe("hiAABB");
    expect(streams).toHaveLength(1); // Applied in order, no divergence restart
  });

  test("returning to bottom flushes batch immediately; resumes frame-by-frame while at bottom", () => {
    openWithSnapshot();
    streams[0]!.emit("text_delta", delta(2, 2, "AA"));
    expect(text()).toBe("hi");
    setConversationStreamAttention("a");
    expect(text()).toBe("hiAA"); // Flushed on attention
    streams[0]!.emit("text_delta", delta(3, 4, "BB"));
    expect(text()).toBe("hiAABB"); // Frame-by-frame
  });

  test("flushes batch before applying node_update (preserves order, avoids false divergence)", async () => {
    openWithSnapshot();
    streams[0]!.emit("text_delta", delta(2, 2, "AA"));
    streams[0]!.emit("node_update", {
      type: "node_update",
      stamp: "s2",
      seq: 3,
      conversationId: "a",
      nodeId: "a-n1",
      nodeIndex: 0,
      node: node("a-n1", "authoritative"),
      updateAt: 300,
      isGenerating: true,
      serverTime: Date.now(),
    });
    expect(text()).toBe("authoritative");
    await wait(320); // No leftover batch to flush when timer fires
    expect(text()).toBe("authoritative");
    expect(streams).toHaveLength(1);
  });
});

describe("windowed pagination and full-detail ensure (Topic 2 I-2)", () => {
  function windowedSnapshot(): ConversationDto {
    return conversation("a", {
      messages: [node("n2", "two")],
      nodesOffset: 2,
      nodeStamps: ["s0", "s1", "s2"],
    });
  }

  test("loadOlderConversationNodes: fetches adjacent slice and prepends; stops at start", async () => {
    const pageCalls: Array<{ before: number; beforeId: string }> = [];
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationNodesPage: (_id, before, beforeId) => {
        pageCalls.push({ before, beforeId });
        return Promise.resolve({
          nodes: [node("n0", "zero"), node("n1", "one")],
          stamps: ["s0", "s1"],
          offset: 0,
          updateAt: 100,
        });
      },
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", { type: "snapshot", seq: 1, conversation: windowedSnapshot(), serverTime: Date.now() } as ConversationStreamEvent);

    await loadOlderConversationNodes("a");
    expect(pageCalls).toEqual([{ before: 2, beforeId: "n2" }]);
    const detail = entries()["a"]!.detail!;
    expect(detail.nodesOffset).toBe(0);
    expect(detail.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);

    await loadOlderConversationNodes("a");
    expect(pageCalls).toHaveLength(1); // Reached offset=0, no further requests
  });

  test("slice 409 (structural drift after snapshot) -> reopens stream for fresh snapshot", async () => {
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationNodesPage: () => Promise.reject(new ApiError("Node window out of sync", 409)),
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", { type: "snapshot", seq: 1, conversation: windowedSnapshot(), serverTime: Date.now() } as ConversationStreamEvent);
    expect(streams).toHaveLength(1);
    await loadOlderConversationNodes("a");
    expect(streams).toHaveLength(2); // Reopened (old aborted, new connected)
    expect(streams[0]!.signal?.aborted).toBe(true);
  });

  test("ensureFullConversationDetail: expands windowed via REST; returns cached immediately if full", async () => {
    let fullCalls = 0;
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationSnapshot: () => {
        fullCalls += 1;
        return Promise.resolve(
          conversation("a", {
            messages: [node("n0", "zero"), node("n1", "one"), node("n2", "two")],
            nodesOffset: 0,
            nodeStamps: ["s0", "s1", "s2"],
          }),
        );
      },
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", { type: "snapshot", seq: 1, conversation: windowedSnapshot(), serverTime: Date.now() } as ConversationStreamEvent);

    const full = await ensureFullConversationDetail("a");
    expect(fullCalls).toBe(1);
    expect(full?.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);
    expect(full?.nodesOffset).toBe(0);

    const again = await ensureFullConversationDetail("a");
    expect(fullCalls).toBe(1); // Already full: returned from cache
    expect(again).toBe(entries()["a"]!.detail!);
  });

  test("ensureFullConversationDetail: returns null on fetch failure (caller must not use truncated data)", async () => {
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationSnapshot: () => Promise.reject(new ApiError("boom", 500)),
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", { type: "snapshot", seq: 1, conversation: windowedSnapshot(), serverTime: Date.now() } as ConversationStreamEvent);
    expect(await ensureFullConversationDetail("a")).toBeNull();
  });

  // A2 regression: during generation SSE advances local updateAt every frame, so the full REST snapshot
  // is rejected as stale by the R7-3 monotonic guard — previously export/share always failed mid-generation.
  // History prefix does not change during generation, so stitch the prefix from the full snapshot while keeping the newer local window.
  test("ensureFullConversationDetail: local newer than full snapshot (generating) -> stitches prefix, keeps local window", async () => {
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationSnapshot: () =>
        Promise.resolve(
          conversation("a", {
            messages: [node("n0", "zero"), node("n1", "one"), node("n2", "two (stale)")],
            nodesOffset: 0,
            nodeStamps: ["s0", "s1", "s2-old"],
            updateAt: 100, // Earlier than local 200 -> monotonic guard rejects whole snapshot
          }),
        ),
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", {
        messages: [node("n2", "two (generating, newer)")],
        nodesOffset: 2,
        nodeStamps: ["s0", "s1", "s2"],
        updateAt: 200,
      }),
      serverTime: Date.now(),
    } as ConversationStreamEvent);

    const full = await ensureFullConversationDetail("a");
    expect(full).not.toBeNull();
    expect(full!.nodesOffset).toBe(0);
    expect(full!.messages.map((n) => n.id)).toEqual(["n0", "n1", "n2"]);
    // Local window (newer generating content) is preserved, not overwritten by stale full snapshot
    expect(full!.messages[2]!.messages[0]!.parts).toEqual([{ type: "text", text: "two (generating, newer)" }]);
    expect(full!.updateAt).toBe(200);
  });

  test("ensureFullConversationDetail: seam id mismatch (window drift) -> returns null without forcing stitch", async () => {
    installConversationStreamTestSeam({
      transport: fakeTransport,
      fetchConversationSnapshot: () =>
        Promise.resolve(
          conversation("a", {
            messages: [node("n0", "zero"), node("n1", "one"), node("nX", "structure changed")],
            nodesOffset: 0,
            nodeStamps: ["s0", "s1", "sX"],
            updateAt: 100,
          }),
        ),
    });
    acquireConversationStream("a");
    streams[0]!.emit("snapshot", {
      type: "snapshot",
      seq: 1,
      conversation: conversation("a", {
        messages: [node("n2", "two")],
        nodesOffset: 2,
        nodeStamps: ["s0", "s1", "s2"],
        updateAt: 200,
      }),
      serverTime: Date.now(),
    } as ConversationStreamEvent);

    expect(await ensureFullConversationDetail("a")).toBeNull();
  });
});
