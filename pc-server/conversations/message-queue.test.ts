// conversations/message-queue behavior lock + queue/* endpoints (ledger §1.2 message send queue).
// Semantics: queue holds only pending generations (in-memory); messages persist on dispatch.
// Engine-agnostic via generateAnswer. Locks FIFO/pause/edit/snapshot state machine and
// single-flight (idle direct send / busy enqueue) gating.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-mqueue-test-"));

import type { Conversation, State } from "../foundation/types";
import { textFromParts } from "../foundation/utils";
import { abortGeneration, generating } from "./generation-state";
import { configureWorkingSet, registerConversation } from "./working-set";
import { setState, state } from "../persistence/json-store";
import { handleConversationRoutes } from "../api/handlers/conversations";
import { openConversationsDb, loadConversationNodesFromDb, persistConversation } from "./index";
import { getConversationMeta } from "./read-queries";
import { generateAnswer } from "./orchestrator";
import {
  clearMessageQueue,
  deliverQueuedReply,
  editQueuedMessage,
  enqueueMessage,
  hasQueuedMessages,
  holdMessageQueue,
  isQueueHeldByInterrupt,
  isQueuePaused,
  pauseMessageQueue,
  queueLength,
  queueSnapshotFor,
  releaseMessageQueueHold,
  removeQueuedMessage,
  resumeMessageQueue,
  shiftNextQueued,
  waitForQueuedReply,
} from "./message-queue";
import {
  clearSteeringChannel,
  drainSteeringMessages,
  pushSteeringMessage,
  removeSteeringMessage,
} from "./steering-channel";

const priorState = state;

beforeAll(() => {
  const db = openConversationsDb();
  setState({
    settings: {
      assistantId: "a1",
      assistants: [{ id: "a1", chatModelId: "m1" }],
      chatModelId: "m1",
      providers: [{ id: "p1", name: "p1", type: "openai", baseUrl: "http://127.0.0.1:0", models: [{ id: "m1" }] }],
    },
  } as unknown as State);
  configureWorkingSet({
    loadConversation: (convId) => {
      const meta = getConversationMeta(db, convId);
      if (!meta) return undefined;
      meta.messages = loadConversationNodesFromDb(db, convId);
      return meta;
    },
    isGenerating: (id) => generating.has(id),
    hasSseClients: () => false,
    hasDirty: () => false,
  });
});

function makeConversation(id: string): Conversation {
  const now = Date.now();
  return {
    id,
    assistantId: "a1",
    title: "queue-test",
    messages: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
    chatSuggestions: [],
  } as unknown as Conversation;
}

/** Poll until predicate holds (deterministic E2E sync point; timeout fails test). */
async function waitUntil(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("message-queue state machine", () => {
  test("FIFO: dequeue matches enqueue order; empty snapshot is null", () => {
    const cid = "q-fifo";
    expect(queueSnapshotFor(cid)).toBeNull();
    const a = enqueueMessage(cid, [{ type: "text", text: "A" }]);
    const b = enqueueMessage(cid, [{ type: "text", text: "B" }]);
    expect(queueLength(cid)).toBe(2);
    expect(shiftNextQueued(cid)?.id).toBe(a.id);
    expect(shiftNextQueued(cid)?.id).toBe(b.id);
    expect(shiftNextQueued(cid)).toBeUndefined();
    expect(queueSnapshotFor(cid)).toBeNull();
  });

  test("enqueue snapshots parts immutably: mutating caller draft does not pollute queue", () => {
    const cid = "q-snapshot";
    const parts = [{ type: "text", text: "original" }] as { type: "text"; text: string }[];
    const item = enqueueMessage(cid, parts);
    parts[0]!.text = "mutated draft";
    expect(shiftNextQueued(cid)?.parts[0]).toMatchObject({ text: "original" });
    expect(item.id).toBeTruthy();
  });

  test("pause gate: pause keeps all items, resume restores; in-memory semantics", () => {
    const cid = "q-pause";
    enqueueMessage(cid, [{ type: "text", text: "x" }]);
    pauseMessageQueue(cid);
    expect(isQueuePaused(cid)).toBe(true);
    expect(queueLength(cid)).toBe(1); // pause keeps items
    resumeMessageQueue(cid);
    expect(isQueuePaused(cid)).toBe(false);
  });

  test("edit updates content without changing FIFO order; remove returns deleted item", () => {
    const cid = "q-edit";
    const a = enqueueMessage(cid, [{ type: "text", text: "1" }]);
    const b = enqueueMessage(cid, [{ type: "text", text: "2" }]);
    expect(editQueuedMessage(cid, b.id, [{ type: "text", text: "2-edited" }])).toBe(true);
    // Order unchanged: a is still at head.
    expect(shiftNextQueued(cid)?.id).toBe(a.id);
    expect(shiftNextQueued(cid)?.parts[0]).toMatchObject({ text: "2-edited" });
    // Removing a nonexistent id idempotently returns null.
    expect(removeQueuedMessage(cid, "nope")).toBeNull();
    const c = enqueueMessage(cid, [{ type: "text", text: "3" }]);
    expect(removeQueuedMessage(cid, c.id)?.id).toBe(c.id);
    expect(hasQueuedMessages(cid)).toBe(false);
  });

  test("snapshot derives preview/hasAttachments: trims whitespace, attachment-only fallback", () => {
    const cid = "q-preview";
    enqueueMessage(cid, [{ type: "text", text: "  multi  \n  spaces  " }]);
    enqueueMessage(cid, [{ type: "image", url: "file://x.png" } as never]);
    const snap = queueSnapshotFor(cid)!;
    expect(snap.items[0]!.preview).toBe("multi spaces");
    expect(snap.items[0]!.hasAttachments).toBe(false);
    expect(snap.items[1]!.preview).toBe("");
    expect(snap.items[1]!.hasAttachments).toBe(true);
    clearMessageQueue(cid);
  });

  test("clearMessageQueue clears idempotently (conversation delete path)", () => {
    const cid = "q-clear";
    enqueueMessage(cid, [{ type: "text", text: "x" }]);
    pauseMessageQueue(cid);
    clearMessageQueue(cid);
    expect(queueSnapshotFor(cid)).toBeNull();
    expect(isQueuePaused(cid)).toBe(false);
    clearMessageQueue(cid); // idempotent
  });

  test("voice reply channel: waiter receives delivered text; remove/clear resolves null", async () => {
    const cid = "q-reply";
    const item = enqueueMessage(cid, [{ type: "text", text: "voice line" }], { waitingReply: true });
    expect(item.waitingReply).toBe(true);
    // Deliver normal reply text.
    const p1 = waitForQueuedReply(cid, item.id);
    deliverQueuedReply(cid, item.id, "reply text");
    await expect(p1).resolves.toBe("reply text");
    // Duplicate delivery / unregistered item is an idempotent no-op.
    deliverQueuedReply(cid, item.id, "again");
    deliverQueuedReply(cid, "nonexistent", "x");
    // Removing queued item -> waiter resolves null (withdrawn).
    const item2 = enqueueMessage(cid, [{ type: "text", text: "to be removed" }], { waitingReply: true });
    const p2 = waitForQueuedReply(cid, item2.id);
    removeQueuedMessage(cid, item2.id);
    await expect(p2).resolves.toBeNull();
    // Clearing queue -> pending waiter resolves null.
    const item3 = enqueueMessage(cid, [{ type: "text", text: "clear queue" }], { waitingReply: true });
    const p3 = waitForQueuedReply(cid, item3.id);
    clearMessageQueue(cid);
    await expect(p3).resolves.toBeNull();
  });
});

describe("messages StartOrSteer + queue/* endpoints", () => {
  async function postJson(conversationId: string, subPath: string, body: object): Promise<Response | null> {
    const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/${subPath}`);
    const request = new Request(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    return handleConversationRoutes(request, url, `conversations/${conversationId}/${subPath}`);
  }
  async function del(conversationId: string, subPath: string): Promise<Response | null> {
    const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/${subPath}`);
    return handleConversationRoutes(new Request(url, { method: "DELETE" }), url, `conversations/${conversationId}/${subPath}`);
  }

  test("messages while generating -> enqueues (queued:true), does not append history or abort stream", async () => {
    // Server decides occupancy so frontend does not pick endpoints based on stale isGenerating.
    // Previously messages aborted the active stream on rapid consecutive sends.
    const conv = makeConversation("c-q-busy");
    registerConversation(conv);
    const controller = new AbortController();
    generating.set(conv.id, controller); // simulate active stream
    try {
      const res = await postJson(conv.id, "messages", { parts: [{ type: "text", text: "follow up" }] });
      expect(res!.status).toBe(202);
      const payload = (await res!.json()) as { queued: boolean; id: string };
      expect(payload.queued).toBe(true);
      // Enqueued 1 item; history untouched; active stream not aborted or replaced.
      expect(queueLength(conv.id)).toBe(1);
      expect(conv.messages.length).toBe(0);
      expect(controller.signal.aborted).toBe(false);
      expect(generating.get(conv.id)).toBe(controller);
    } finally {
      generating.delete(conv.id);
      clearMessageQueue(conv.id);
    }
  });

  test("messages while idle -> direct send (queued:false), persists user message without enqueueing", async () => {
    const conv = makeConversation("c-q-idle");
    // Direct path calls persistConversation then triggers generateAnswer.
    const { persistConversation } = await import("./index");
    persistConversation(conv);
    registerConversation(conv);
    const res = await postJson(conv.id, "messages", { parts: [{ type: "text", text: "send directly" }] });
    expect(res!.status).toBe(202);
    const payload = (await res!.json()) as { queued: boolean };
    expect(payload.queued).toBe(false);
    // Idle path matches send: user node persisted immediately, queue stays empty.
    //
    const userNode = conv.messages.find((n) => n.messages[0]?.role === "USER");
    expect(userNode?.messages[0]?.parts[0]).toMatchObject({ type: "text", text: "send directly" });
    expect(hasQueuedMessages(conv.id)).toBe(false);
  });

  test("pause/resume toggles paused bit; resume while generating does not preempt", async () => {
    const conv = makeConversation("c-q-pr");
    registerConversation(conv);
    const controller = new AbortController();
    generating.set(conv.id, controller);
    try {
      enqueueMessage(conv.id, [{ type: "text", text: "wait" }]);
      await postJson(conv.id, "queue/pause", {});
      expect(isQueuePaused(conv.id)).toBe(true);
      // Resume while generating: clears paused flag without preempting active stream.
      await postJson(conv.id, "queue/resume", {});
      expect(isQueuePaused(conv.id)).toBe(false);
      expect(queueLength(conv.id)).toBe(1);
      expect(controller.signal.aborted).toBe(false);
    } finally {
      generating.delete(conv.id);
      clearMessageQueue(conv.id);
    }
  });

  test("edit/delete queued item; deleting unknown id returns 404", async () => {
    const conv = makeConversation("c-q-crud");
    registerConversation(conv);
    const controller = new AbortController();
    generating.set(conv.id, controller);
    try {
      const item = enqueueMessage(conv.id, [{ type: "text", text: "old" }]);
      const edit = await postJson(conv.id, `queue/${item.id}`, { parts: [{ type: "text", text: "new" }] });
      expect(edit!.status).toBe(200);
      expect(queueSnapshotFor(conv.id)!.items[0]!.preview).toBe("new");
      const missing = await del(conv.id, "queue/does-not-exist");
      expect(missing!.status).toBe(404);
      const removed = await del(conv.id, `queue/${item.id}`);
      expect(removed!.status).toBe(200);
      expect(hasQueuedMessages(conv.id)).toBe(false);
    } finally {
      generating.delete(conv.id);
      clearMessageQueue(conv.id);
    }
  });

  test("messages during compaction returns 409 (prevents compaction overwrite)", async () => {
    const conv = makeConversation("c-q-mutex");
    registerConversation(conv);
    const { compressing } = await import("./generation-state");
    compressing.set(conv.id, Date.now());
    try {
      const res = await postJson(conv.id, "messages", { parts: [{ type: "text", text: "x" }] });
      expect(res!.status).toBe(409);
      expect(((await res!.json()) as { errorCode?: string }).errorCode).toBe("compress_in_progress");
      expect(hasQueuedMessages(conv.id)).toBe(false);
    } finally {
      compressing.delete(conv.id);
    }
  });
});

// Dispatch E2E: after current stream finishes, head queued item triggers and persists
// via generateAnswer. Uses a fake OpenAI SSE upstream to enqueue during turn 1.
//
describe("message queue dispatch (post-turn continuation)", () => {
  test("enqueue during turn 1 -> auto-dispatches turn 2 on finish and persists message", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-dispatch");
    persistConversation(conv);
    registerConversation(conv);
    // First user message persisted (queue dispatches the second).
    conv.messages.push({
      id: "c-q-dispatch-n1",
      selectIndex: 0,
      messages: [{
        id: "c-q-dispatch-m1",
        role: "USER",
        parts: [{ type: "text", text: "turn 1" }],
        annotations: [],
        createdAt: new Date().toISOString(),
        finishedAt: null,
        translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Fake upstream with 2 turns: turn 1 enqueues during beforeRespond, turn 2 replies.
    const server = await startFakeOpenAiSse([
      { content: "reply 1", beforeRespond: () => { enqueueMessage(conv.id, [{ type: "text", text: "turn 2 question" }]); } },
      { content: "reply 2" },
    ]);
    try {
      const ourModel = model("fake-model", "Dispatch Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Dispatch Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      await generateAnswer(conv); // turn 1 (enqueues during response)
      await waitUntil(() => server.requests.length >= 2); // wait for turn 2 dispatch

      // Upstream received 2 requests and second user message is persisted in history.
      expect(server.requests.length).toBe(2);
      const queuedUserNode = conv.messages.find((n) =>
        n.messages.some((m) => m.role === "USER" && JSON.stringify(m.parts).includes("turn 2 question")),
      );
      expect(queuedUserNode).toBeTruthy();
      expect(hasQueuedMessages(conv.id)).toBe(false); // queue drained
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      setState(priorState);
    }
  });

  test("auto-pause on failure: keeps queue paused without auto-continuing", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-fail");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-fail-n1", selectIndex: 0,
      messages: [{
        id: "c-q-fail-m1", role: "USER", parts: [{ type: "text", text: "will fail" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Script has 1 turn; missing turn 2 returns 500 -> triggers failure pause.
    const server = await startFakeOpenAiSse([{ content: "x", beforeRespond: () => { enqueueMessage(conv.id, [{ type: "text", text: "pending" }]); } }]);
    try {
      const ourModel = model("fake-model", "Fail Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Fail Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      // Turn 1 succeeds, dispatch requests turn 2 -> 500 -> failure branch pauses queue.
      await generateAnswer(conv);
      await waitUntil(() => server.requests.length >= 2);
      await waitUntil(() => isQueuePaused(conv.id));
      // Failure keeps queued items for user resume without clearing.
      expect(isQueuePaused(conv.id)).toBe(true);
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      setState(priorState);
    }
  });
});

// ── Terminal 3-state (matching Codex ThreadIdleCause) ─────────────────────
// Interrupted (user stop) -> hold; Failed -> pause; Completed -> continue.
// Completed/Failed are locked above; below locks Interrupted.
describe("terminal 3-state: interrupt hold", () => {
  test("hold keeps all items with snapshot interrupted; resume clears both", () => {
    const cid = "q-hold";
    enqueueMessage(cid, [{ type: "text", text: "standby" }]);
    holdMessageQueue(cid);
    expect(isQueueHeldByInterrupt(cid)).toBe(true);
    expect(isQueuePaused(cid)).toBe(false); // separate flag from failure pause
    expect(queueLength(cid)).toBe(1); // hold keeps items
    // Snapshot reason: interrupted (user stop) vs failed (error recovery);
    // when both are set, failed takes precedence.
    expect(queueSnapshotFor(cid)?.held).toBe("interrupted");
    pauseMessageQueue(cid);
    expect(queueSnapshotFor(cid)?.held).toBe("failed");
    resumeMessageQueue(cid);
    expect(isQueueHeldByInterrupt(cid)).toBe(false);
    expect(isQueuePaused(cid)).toBe(false);
    expect(queueSnapshotFor(cid)?.held).toBeNull();
    clearMessageQueue(cid);
  });

  test("messages enqueued after hold stay held until release", () => {
    const cid = "q-hold-2";
    holdMessageQueue(cid);
    enqueueMessage(cid, [{ type: "text", text: "later" }]);
    expect(isQueueHeldByInterrupt(cid)).toBe(true);
    // Explicit release (same as idle direct send / voice send).
    releaseMessageQueueHold(cid);
    expect(isQueueHeldByInterrupt(cid)).toBe(false);
    clearMessageQueue(cid);
  });

  test("e2e: stop interrupts active stream -> queue does not auto-dispatch until resume", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-stop");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-stop-n1", selectIndex: 0,
      messages: [{
        id: "c-q-stop-m1", role: "USER", parts: [{ type: "text", text: "running" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Turn 1 suspends in beforeRespond while enqueuing and simulating user stop;
    // if turn 2 is requested before resume, the test fails.
    //
    const firstRespondGate = new Promise<void>(() => {});
    let releaseFirstRespond = (_: void) => {};
    void new Promise<void>((resolve) => { releaseFirstRespond = resolve; });
    const server = await startFakeOpenAiSse([
      {
        content: "working",
        toolCalls: [{ id: "t1", name: "no_such_tool", arguments: "{}" }],
        beforeRespond: async () => {
          enqueueMessage(conv.id, [{ type: "text", text: "queued do not run" }]);
          await firstRespondGate; // wait until test triggers stop sequence
        },
      },
      { content: "unexpected turn 2" },
    ]);
    try {
      const ourModel = model("fake-model", "Stop Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Stop Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      const gen = generateAnswer(conv); // start turn 1 (blocks on beforeRespond gate)
      // Wait for first request, then simulate stop endpoint (abort -> delete -> holdMessageQueue).
      //
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (server.requests.length >= 1) { clearInterval(timer); resolve(); }
        }, 10);
      });
      abortGeneration(conv.id, "interrupted");
      generating.delete(conv.id);
      holdMessageQueue(conv.id);
      releaseFirstRespond(); // release turn 1 stream — should abort immediately
      await gen; // abort settles with hold active, blocking finally dispatch

      // Queue intact and held.
      expect(hasQueuedMessages(conv.id)).toBe(true);
      expect(isQueueHeldByInterrupt(conv.id)).toBe(true);
      // Upstream received no second request (core assertion).
      expect(server.requests.length).toBe(1);

      // resume unholds and dispatches head item.
      resumeMessageQueue(conv.id);
      const { dispatchMessageQueue } = await import("./orchestrator");
      dispatchMessageQueue(conv.id);
      await new Promise<void>((resolve) => {
        const timer = setInterval(() => {
          if (server.requests.length >= 2) { clearInterval(timer); resolve(); }
        }, 10);
      });
      expect(hasQueuedMessages(conv.id)).toBe(false); // head item dispatched
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      setState(priorState);
    }
  });

  test("e2e: replaced abort does not hold queue even if old stream settles before new registration", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-replaced");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-replaced-n1", selectIndex: 0,
      messages: [{
        id: "c-q-replaced-m1", role: "USER", parts: [{ type: "text", text: "first" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Regression window: messages aborts old stream then awaits OCR before registering new stream;
    // old stream catch must not treat replaced as user interrupt and hold the queue.
    //
    let releaseFirstRespond = (_: void) => {};
    const firstRespondGate = new Promise<void>((resolve) => { releaseFirstRespond = resolve; });
    const server = await startFakeOpenAiSse([
      { content: "old stream", beforeRespond: () => firstRespondGate },
    ]);
    try {
      const ourModel = model("fake-model", "Replaced Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Replaced Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      const gen = generateAnswer(conv);
      await waitUntil(() => server.requests.length >= 1);
      // Mark replaced and clear registry while delaying new stream registration (slow OCR window).
      abortGeneration(conv.id, "replaced");
      generating.delete(conv.id);
      enqueueMessage(conv.id, [{ type: "text", text: "enqueued during takeover" }]);
      releaseFirstRespond();
      await gen;

      expect(isQueueHeldByInterrupt(conv.id)).toBe(false);
      expect(isQueuePaused(conv.id)).toBe(false);
      expect(queueSnapshotFor(conv.id)?.held).toBeNull();
      // Replaced old stream does not dispatch head item (takeover owns continuation).
      //
      expect(hasQueuedMessages(conv.id)).toBe(true);
      expect(server.requests.length).toBe(1);
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      setState(priorState);
    }
  });
});

// ── steering (matching Codex pending_input) ──────────────────────────────
// Messages sent during generation inject at the next model request boundary.
describe("steering turn-boundary injection", () => {
  test("channel: push is idempotent, drain only takes items still in FIFO, remove by id", () => {
    const cid = "s-chan";
    const a = enqueueMessage(cid, [{ type: "text", text: "a" }]);
    const b = enqueueMessage(cid, [{ type: "text", text: "b" }]);
    pushSteeringMessage(cid, a.id, [{ type: "text", text: "a" }]);
    pushSteeringMessage(cid, b.id, [{ type: "text", text: "b" }]);
    // Repeated push for same id keeps latest.
    pushSteeringMessage(cid, a.id, [{ type: "text", text: "a-edited" }]);
    // Withdraw b: drain filters it out via isStillQueued.
    removeQueuedMessage(cid, b.id);
    const drained = drainSteeringMessages(cid, (itemId) =>
      (queueSnapshotFor(cid)?.items.some((it) => it.id === itemId)) ?? false);
    expect(drained.map((it) => it.id)).toEqual([a.id]);
    expect(drained[0]!.parts[0]).toMatchObject({ text: "a-edited" });
    // Channel empty after drain.
    expect(drainSteeringMessages(cid, () => true)).toEqual([]);
    // Edit path: remove by id after push.
    const c = enqueueMessage(cid, [{ type: "text", text: "c" }]);
    pushSteeringMessage(cid, c.id, [{ type: "text", text: "c" }]);
    removeSteeringMessage(cid, c.id);
    expect(drainSteeringMessages(cid, () => true)).toEqual([]);
    clearMessageQueue(cid);
    clearSteeringChannel(cid);
  });

  test("e2e: tool-round boundary injection — steering text appears in request 2 and is removed from queue", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-steer");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-steer-n1", selectIndex: 0,
      messages: [{
        id: "c-q-steer-m1", role: "USER", parts: [{ type: "text", text: "start" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Turn 1 issues a tool call; after tool batch, loop hits steering boundary and injects.
    //
    const server = await startFakeOpenAiSse([
      {
        content: "checking first",
        toolCalls: [{ id: "t1", name: "no_such_tool", arguments: "{}" }],
        beforeRespond: () => {
          const item = enqueueMessage(conv.id, [{ type: "text", text: "Note: check latest version" }]);
          pushSteeringMessage(conv.id, item.id, [{ type: "text", text: "Note: check latest version" }]);
        },
      },
      { content: "Got it, checked with your note" },
    ]);
    try {
      const ourModel = model("fake-model", "Steer Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Steer Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      await generateAnswer(conv); // full run (2 requests)

      // 1) Request 2 messages include injected user turn.
      expect(server.requests.length).toBe(2);
      const secondBody = server.requests[1]! as { messages?: Array<{ role: string; content: string }> };
      const messages = secondBody.messages ?? [];
      const steerTurn = messages.find((m) => m.role === "user" && String(m.content).includes("check latest version"));
      expect(steerTurn).toBeTruthy();
      // Injected after tool result (role:"tool").
      const lastToolIdx = messages.map((m) => m.role).lastIndexOf("tool");
      const steerIdx = messages.indexOf(steerTurn!);
      expect(steerIdx).toBeGreaterThan(lastToolIdx);

      // 2) Steering message persisted as a user node.
      const steerNode = conv.messages.find((n) =>
        n.messages.some((m) => m.role === "USER" && JSON.stringify(m.parts).includes("check latest version")),
      );
      expect(steerNode).toBeTruthy();
      // 3) Item removed from queue (no 3rd turn dispatched).
      expect(hasQueuedMessages(conv.id)).toBe(false);
      expect(server.requests.length).toBe(2); // no 3rd turn
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      clearSteeringChannel(conv.id);
      setState(priorState);
    }
  });

  test("e2e: final round of plain text stream is also a boundary — continues in same generation", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-steer-final");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-steer-final-n1", selectIndex: 0,
      messages: [{
        id: "c-q-steer-final-m1", role: "USER", parts: [{ type: "text", text: "answer directly" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    const server = await startFakeOpenAiSse([
      { content: "turn 1 done", beforeRespond: () => {
        const item = enqueueMessage(conv.id, [{ type: "text", text: "continue from here" }]);
        pushSteeringMessage(conv.id, item.id, [{ type: "text", text: "continue from here" }]);
      } },
      { content: "continued turn 2" },
    ]);
    try {
      const ourModel = model("fake-model", "FinalBoundary Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "FinalBoundary Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      await generateAnswer(conv);
      // Turn 1 request does not contain steering text (arrived during response).
      const firstBody = server.requests[0]! as { messages?: Array<{ role: string; content: string }> };
      expect((firstBody.messages ?? []).some((m) => String(m.content).includes("continue from here"))).toBe(false);
      // Second request fires inside same generateAnswer, replaying turn 1 assistant text followed by steer user.
      //
      expect(server.requests.length).toBe(2);
      const second = server.requests[1]! as { messages: Array<{ role: string; content: string; tool_calls?: unknown }> };
      const replayIdx = second.messages.findIndex((m) => m.role === "assistant" && String(m.content).includes("turn 1 done"));
      const steerIdx = second.messages.findIndex((m) => m.role === "user" && String(m.content).includes("continue from here"));
      expect(replayIdx).toBeGreaterThan(-1);
      expect(steerIdx).toBe(replayIdx + 1);
      expect("tool_calls" in second.messages[replayIdx]!).toBe(false); // no tool_calls on tool-free replay
      // Node order [user_1, ai_1 (sealed), steer_user, ai_2]; queue cleared, no 3rd turn.
      const roles = conv.messages.map((n) => n.messages[n.selectIndex]?.role);
      expect(roles).toEqual(["USER", "ASSISTANT", "USER", "ASSISTANT"]);
      expect(textFromParts(conv.messages[1]!.messages[0]!.parts)).toBe("turn 1 done");
      expect(textFromParts(conv.messages[3]!.messages[0]!.parts)).toBe("continued turn 2");
      expect(conv.messages[1]!.messages[0]!.finishedAt).toBeTruthy();
      expect(conv.messages[3]!.messages[0]!.finishedAt).toBeTruthy();
      expect(hasQueuedMessages(conv.id)).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      expect(server.requests.length).toBe(2);
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      clearSteeringChannel(conv.id);
      setState(priorState);
    }
  });

  test("e2e: steer boundary splits node — ai_1 sealed + steer user + ai_2 takes over", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-steer-split");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-steer-split-n1", selectIndex: 0,
      messages: [{
        id: "c-q-steer-split-m1", role: "USER", parts: [{ type: "text", text: "start" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Turn 1 calls a tool (triggers steerBoundary split); turn 2 writes into ai_2.
    const server = await startFakeOpenAiSse([
      {
        content: "checking first",
        toolCalls: [{ id: "t1", name: "no_such_tool", arguments: "{}" }],
        beforeRespond: () => {
          const item = enqueueMessage(conv.id, [{ type: "text", text: "interjection" }]);
          pushSteeringMessage(conv.id, item.id, [{ type: "text", text: "interjection" }]);
        },
      },
      { content: "continuing with interjection" },
    ]);
    try {
      const ourModel = model("fake-model", "Split Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "Split Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      await generateAnswer(conv); // full run (2 requests, steer splits at boundary)
      await waitUntil(() => server.requests.length >= 2);
      // Queue cleared, no 3rd turn.
      await waitUntil(() => !generating.has(conv.id));

      // Core assertion: node order is [user_1, ai_1, steer_user, ai_2].
      //
      const roles = conv.messages.map((n) => n.messages[n.selectIndex]?.role);
      expect(roles).toEqual(["USER", "ASSISTANT", "USER", "ASSISTANT"]);

      const ai1 = conv.messages[1]!.messages[conv.messages[1]!.selectIndex]!;
      const steerUser = conv.messages[2]!.messages[conv.messages[2]!.selectIndex]!;
      const ai2 = conv.messages[3]!.messages[conv.messages[3]!.selectIndex]!;

      // ai_1 is sealed with pre-split output only (turn 1 text + tool card).
      // No bytes from turn 2 leak into ai_1.
      //
      expect(ai1.role).toBe("ASSISTANT");
      expect(ai1.finishedAt).toBeTruthy();
      expect(ai1.parts.some((p) => (p as { type?: string }).type === "tool")).toBe(true);
      expect(textFromParts(ai1.parts)).toBe("checking first");

      // steer user is a full bubble with steered annotation.
      expect(steerUser.role).toBe("USER");
      expect(JSON.stringify(steerUser.parts)).toContain("interjection");
      expect((steerUser.annotations as Array<{ type?: string }>).some((a) => a.type === "steered")).toBe(true);

      // ai_2 owns turn 2 output cleanly (sealed, no loading, no ai_1 tool parts).
      //
      expect(ai2.role).toBe("ASSISTANT");
      expect(textFromParts(ai2.parts)).toBe("continuing with interjection");
      expect(ai2.finishedAt).toBeTruthy();
      expect(ai2.parts.some((p) => (p as { type?: string }).type === "loading")).toBe(false);
      expect(ai2.parts.some((p) => (p as { type?: string }).type === "tool")).toBe(false);

      // Steer item removed from queue, no 3rd turn.
      expect(hasQueuedMessages(conv.id)).toBe(false);
      expect(server.requests.length).toBe(2);
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      clearSteeringChannel(conv.id);
      setState(priorState);
    }
  });

  test("e2e: steer on tool-only turn — ai_1 keeps tool card, continuation goes to ai_2", async () => {
    const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");
    const { model, provider } = await import("../model-providers");
    const { defaultState } = await import("../app-config/defaults");
    const { defaultAssistant } = await import("../assistants");

    const conv = makeConversation("c-q-steer-toolonly");
    persistConversation(conv);
    registerConversation(conv);
    conv.messages.push({
      id: "c-q-steer-toolonly-n1", selectIndex: 0,
      messages: [{
        id: "c-q-steer-toolonly-m1", role: "USER", parts: [{ type: "text", text: "start" }],
        annotations: [], createdAt: new Date().toISOString(), finishedAt: null, translation: null,
      }],
    } as never);
    persistConversation(conv);

    // Turn 1 invokes a tool with no text; ai_1 is non-empty and sealed with the tool card.
    //
    //
    //
    const server = await startFakeOpenAiSse([
      {
        toolCalls: [{ id: "t1", name: "no_such_tool", arguments: "{}" }],
        beforeRespond: () => {
          const item = enqueueMessage(conv.id, [{ type: "text", text: "early interjection" }]);
          pushSteeringMessage(conv.id, item.id, [{ type: "text", text: "early interjection" }]);
        },
      },
      { content: "got interjection, answering directly" },
    ]);
    try {
      const ourModel = model("fake-model", "ToolOnlySplit Test");
      const ourProvider = provider({
        id: crypto.randomUUID(), name: "ToolOnlySplit Provider", baseUrl: server.baseUrl,
        apiKey: "sk-test", enabled: true, models: [ourModel],
      });
      const next = defaultState();
      next.settings.assistantId = "a1";
      next.settings.assistants = [{ ...defaultAssistant(), id: "a1" }];
      next.settings.providers = [ourProvider];
      next.settings.chatModelId = ourModel.id;
      next.settings.fastModelId = "";
      setState(next as State);

      await generateAnswer(conv);
      await waitUntil(() => server.requests.length >= 2);
      await waitUntil(() => !generating.has(conv.id));

      // ai_1 sealed with tool card; order [user_1, ai_1, steer_user, ai_2].
      const roles = conv.messages.map((n) => n.messages[n.selectIndex]?.role);
      expect(roles).toEqual(["USER", "ASSISTANT", "USER", "ASSISTANT"]);
      const ai1 = conv.messages[1]!.messages[conv.messages[1]!.selectIndex]!;
      const steerUser = conv.messages[2]!.messages[conv.messages[2]!.selectIndex]!;
      const ai2 = conv.messages[3]!.messages[conv.messages[3]!.selectIndex]!;
      expect(ai1.finishedAt).toBeTruthy();
      expect(ai1.parts.some((p) => (p as { type?: string }).type === "tool")).toBe(true);
      expect(textFromParts(ai1.parts)).toBe(""); // turn 2 text must not leak into ai_1
      expect(JSON.stringify(steerUser.parts)).toContain("early interjection");
      expect((steerUser.annotations as Array<{ type?: string }>).some((a) => a.type === "steered")).toBe(true);
      expect(textFromParts(ai2.parts)).toBe("got interjection, answering directly");
      expect(ai2.finishedAt).toBeTruthy();
    } finally {
      await server.close();
      clearMessageQueue(conv.id);
      clearSteeringChannel(conv.id);
      setState(priorState);
    }
  });
});
