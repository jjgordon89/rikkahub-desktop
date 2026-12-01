// Full audit 4-1 (P1) regression test: when SSE broadcast hits a dead controller (client disconnected before cancel removed it), it must
// (1) not throw (especially 33ms node broadcasts inside setTimeout where uncaught exceptions kill the Bun process),
// (2) remove the dead controller from the set (preventing repeated throws), and (3) continue iterating so live clients still receive events.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  broadcastConversation,
  broadcastList,
  broadcastNodeUpdate,
  conversationClients,
  appClients,
} from "./sse";
import { setState, state } from "../persistence/json-store";
import type { Conversation, MessageNode, State } from "../foundation/types";

// broadcastList reads state.settings.assistantId; test process does not run loadState, so seed minimal state.
const priorState = state;
beforeAll(() => setState({ settings: { assistantId: "a1" } } as unknown as State));
afterAll(() => setState(priorState));

type Ctl = ReadableStreamDefaultController<Uint8Array>;

/** Create a controllable SSE controller. After close(), enqueue throws "Controller is already closed". */
function makeController(): { ctl: Ctl; received: Uint8Array[] } {
  let ctl!: Ctl;
  const received: Uint8Array[] = [];
  new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  const rawEnqueue = ctl.enqueue.bind(ctl);
  ctl.enqueue = ((chunk: Uint8Array) => { rawEnqueue(chunk); received.push(chunk); }) as Ctl["enqueue"];
  return { ctl, received };
}

function deadController(): Ctl {
  const { ctl } = makeController();
  ctl.close();
  return ctl;
}

const node: MessageNode = { id: "n1", messages: [], selectIndex: 0 };
const conv = {
  id: "c-sse",
  assistantId: "a1",
  title: "t",
  systemPrompt: null,
  messages: [node],
  chatSuggestions: [],
  isPinned: false,
  createAt: 1,
  updateAt: 2,
} as Conversation;

describe("4-1 bug repro: bare enqueue on dead controller throws", () => {
  test("enqueue after close throws TypeError (proving original crash mechanism)", () => {
    const ctl = deadController();
    expect(() => ctl.enqueue(new Uint8Array([1]))).toThrow();
  });
});

describe("broadcastTo semantics (verified via public broadcast functions)", () => {
  test("broadcastList: dead connection does not throw, is removed, and live connection still receives", () => {
    appClients.clear();
    const dead = deadController();
    const live = makeController();
    appClients.add(dead);
    appClients.add(live.ctl);

    expect(() => broadcastList()).not.toThrow();
    expect(appClients.has(dead)).toBe(false); // Dead connection removed
    expect(appClients.has(live.ctl)).toBe(true);
    expect(live.received.length).toBe(1); // Iteration not interrupted
    appClients.clear();
  });

  test("broadcastNodeUpdate (33ms throttled path): dead connection does not throw and is removed", () => {
    const set = new Set<Ctl>();
    const dead = deadController();
    const live = makeController();
    set.add(dead);
    set.add(live.ctl);
    conversationClients.set(conv.id, set);

    expect(() => broadcastNodeUpdate(conv, node)).not.toThrow();
    expect(set.has(dead)).toBe(false);
    expect(live.received.length).toBe(1);
    conversationClients.delete(conv.id);
  });

  test("broadcastConversation: dead connection first in set does not affect subsequent clients", () => {
    appClients.clear();
    const set = new Set<Ctl>();
    const dead = deadController();
    const live1 = makeController();
    const live2 = makeController();
    set.add(dead); // Set preserves insertion order; dead is visited first
    set.add(live1.ctl);
    set.add(live2.ctl);
    conversationClients.set(conv.id, set);

    expect(() => broadcastConversation(conv)).not.toThrow();
    expect(set.size).toBe(2);
    expect(live1.received.length).toBe(1);
    expect(live2.received.length).toBe(1);
    conversationClients.delete(conv.id);
  });
});
