// 2-1 regression: regenerate / messages/edit / compress must abort any in-flight stream and
// remove it from generating (matching send), preventing orphaned streams.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import type { Conversation, State } from "../foundation/types";
import { compressing, generating } from "../conversations/generation-state";
import { configureWorkingSet, registerConversation } from "../conversations/working-set";
import { setState, state } from "../persistence/json-store";
import { handleConversationRoutes } from "./handlers/conversations";

const priorState = state;

beforeAll(() => {
  setState({ settings: { assistantId: "a1", assistants: [], chatModelId: "" } } as unknown as State);
  configureWorkingSet({
    loadConversation: () => undefined,
    isGenerating: (id) => generating.has(id),
    hasSseClients: () => false,
    hasDirty: () => false,
  });
});

afterAll(() => {
  setState(priorState);
});

function makeConversation(id: string): Conversation {
  const now = Date.now();
  return {
    id,
    assistantId: "a1",
    title: "abort-guard",
    messages: [
      {
        id: `${id}-n1`,
        selectIndex: 0,
        messages: [
          {
            id: `${id}-m1`,
            role: "USER",
            parts: [{ type: "text", text: "hello" }],
            annotations: [],
            createdAt: new Date(now).toISOString(),
            finishedAt: null,
            translation: null,
          },
        ],
      },
    ],
    isPinned: false,
    createAt: now,
    updateAt: now,
    chatSuggestions: [],
  } as unknown as Conversation;
}

async function postCompress(conversationId: string): Promise<Response | null> {
  const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/compress`);
  const request = new Request(url, {
    method: "POST",
    body: JSON.stringify({}),
    headers: { "content-type": "application/json" },
  });
  return handleConversationRoutes(request, url, `conversations/${conversationId}/compress`);
}

describe("abort guard across entry points (2-1)", () => {
  test("compress aborts in-flight stream and removes it from generating", async () => {
    const conv = makeConversation("c-abort-1");
    registerConversation(conv);
    const controller = new AbortController();
    generating.set(conv.id, controller);

    const response = await postCompress(conv.id);

    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
    expect(controller.signal.aborted).toBe(true);
    expect(generating.has(conv.id)).toBe(false);
  });

  test("no-op when no stream is in flight", async () => {
    const conv = makeConversation("c-abort-2");
    registerConversation(conv);

    const response = await postCompress(conv.id);

    expect(response).not.toBeNull();
    expect(response!.status).toBe(400);
    expect(generating.has(conv.id)).toBe(false);
  });
});

// Audit fix: compaction overwrites messages from snapshot; reject send/regenerate/edit with
// 409 + compress_in_progress while compaction is active.
describe("compaction write exclusion", () => {
  async function postJson(conversationId: string, subPath: string, body: object): Promise<Response | null> {
    const url = new URL(`http://127.0.0.1/api/conversations/${conversationId}/${subPath}`);
    const request = new Request(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
    return handleConversationRoutes(request, url, `conversations/${conversationId}/${subPath}`);
  }

  const entries: Array<[label: string, subPath: (conv: Conversation) => string, body: object]> = [
    ["send", () => "messages", { parts: [{ type: "text", text: "message during compaction" }] }],
    ["regenerate", () => "regenerate", { messageId: "whatever" }],
    ["edit", (conv) => `messages/${conv.id}-m1/edit`, { parts: [{ type: "text", text: "edited" }] }],
  ];

  for (const [label, subPathOf, body] of entries) {
    test(`${label} returns 409 + compress_in_progress during compaction without mutating conversation`, async () => {
      const conv = makeConversation(`c-mutex-${label}`);
      registerConversation(conv);
      compressing.set(conv.id, Date.now());
      try {
        const response = await postJson(conv.id, subPathOf(conv), body);
        expect(response).not.toBeNull();
        expect(response!.status).toBe(409);
        const payload = (await response!.json()) as { errorCode?: string };
        expect(payload.errorCode).toBe("compress_in_progress");
        // Conversation unchanged: no new node written and no generation started.
        expect(conv.messages.length).toBe(1);
        expect(generating.has(conv.id)).toBe(false);
      } finally {
        compressing.delete(conv.id);
      }
    });
  }
});
