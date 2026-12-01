// Batch 6 G1 regression: OCR fire-and-forget continuation must discard results if conversation was deleted.
// Uses gated mock.module delegates so mocks pass through to real implementations outside this test.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import type { Conversation, State } from "../foundation/types";
import { configureWorkingSet, registerConversation, removeConversations } from "../conversations/working-set";
import { generating } from "../conversations/generation-state";
import { setState, state } from "../persistence/json-store";

import * as actualConversations from "../conversations/index";
import * as actualAuxiliary from "../conversations/auxiliary";
import * as actualOrchestrator from "../conversations/orchestrator";

// Capture real function references before mock.module (namespace imports are live bindings).
const realPersistConversation = actualConversations.persistConversation;
const realDeletePcConversations = actualConversations.deletePcConversations;
const realMarkOcrPendingParts = actualAuxiliary.markOcrPendingParts;
const realAttachOcrToImageParts = actualAuxiliary.attachOcrToImageParts;
const realGenerateAnswer = actualOrchestrator.generateAnswer;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const persistedIds: string[] = [];
const generatedIds: string[] = [];
let ocrGate = deferred();

// Gated delegate: intercept only when guardActive is true, otherwise forward to real implementation.
let guardActive = false;
mock.module("../conversations/index", () => ({
  ...actualConversations,
  persistConversation: (conv: Conversation) => {
    if (!guardActive) return realPersistConversation(conv);
    persistedIds.push(conv.id);
  },
  deletePcConversations: (...args: Parameters<typeof realDeletePcConversations>) => {
    if (!guardActive) return realDeletePcConversations(...args);
  },
}));
mock.module("../conversations/auxiliary", () => ({
  ...actualAuxiliary,
  markOcrPendingParts: (...args: Parameters<typeof realMarkOcrPendingParts>) =>
    guardActive ? args[0] : realMarkOcrPendingParts(...args),
  attachOcrToImageParts: async (...args: Parameters<typeof realAttachOcrToImageParts>) => {
    if (!guardActive) return realAttachOcrToImageParts(...args);
    await ocrGate.promise;
    return args[0];
  },
}));
mock.module("../conversations/orchestrator", () => ({
  ...actualOrchestrator,
  generateAnswer: async (conv: Conversation, ...rest: unknown[]) => {
    if (!guardActive) return realGenerateAnswer(conv, ...(rest as []));
    generatedIds.push(conv.id);
  },
}));

const { handleConversationRoutes } = await import("./handlers/conversations");
const { deleteConversationsById } = await import("../conversations/helpers");

const priorState = state;

beforeAll(() => {
  guardActive = true;
  setState({
    settings: {
      assistantId: "a1",
      assistants: [{ id: "a1", name: "guard-test", chatModelId: null, presetMessages: [], regexes: [] }],
      chatModelId: "",
      providers: [],
    },
  } as unknown as State);
  configureWorkingSet({
    loadConversation: () => undefined,
    isGenerating: (id) => generating.has(id),
    hasSseClients: () => false,
    hasDirty: () => false,
  });
});

afterAll(() => {
  guardActive = false;
  setState(priorState);
  removeConversations(["g1-del", "g1-live"]);
});

function makeConversation(id: string): Conversation {
  const now = Date.now();
  return {
    id,
    assistantId: "a1",
    title: "guard",
    systemPrompt: null,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
  } as unknown as Conversation;
}

async function postMessage(conversationId: string): Promise<Response | null> {
  const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/messages`);
  const request = new Request(url, {
    method: "POST",
    body: JSON.stringify({ parts: [{ type: "text", text: "hello" }] }),
    headers: { "content-type": "application/json" },
  });
  return handleConversationRoutes(request, url, `conversations/${conversationId}/messages`);
}

async function settleContinuation() {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

describe("OCR continuation delete guard (Batch 6 G1)", () => {
  test("deleting conversation before OCR finishes: no resurrection persist, no generation", async () => {
    ocrGate = deferred();
    persistedIds.length = 0;
    generatedIds.length = 0;
    const conv = makeConversation("g1-del");
    registerConversation(conv);

    const response = await postMessage(conv.id);
    expect(response?.status).toBe(202);
    // Initial synchronous persist of user message before deletion
    expect(persistedIds).toEqual(["g1-del"]);

    // Baseline after delete completes (abortConversationGeneration may persist once before deletePcConversations)
    deleteConversationsById(new Set([conv.id]));
    const persistCountAfterDelete = persistedIds.length;

    ocrGate.resolve();
    await settleContinuation();

    // Guard triggered: no persist or generateAnswer after deletion
    expect(persistedIds.length).toBe(persistCountAfterDelete);
    expect(generatedIds).toEqual([]);
  });

  test("normal path (not deleted): persists and triggers generation after OCR", async () => {
    ocrGate = deferred();
    persistedIds.length = 0;
    generatedIds.length = 0;
    const conv = makeConversation("g1-live");
    registerConversation(conv);

    const response = await postMessage(conv.id);
    expect(response?.status).toBe(202);

    ocrGate.resolve();
    await settleContinuation();

    expect(persistedIds).toEqual(["g1-live", "g1-live"]);
    expect(generatedIds).toEqual(["g1-live"]);
  });
});
