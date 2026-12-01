// working-set unit tests (DB-first batch 2a): single-instance guarantee, refcounting, 4 sweep conditions, register/invalidate.
import { beforeEach, describe, expect, test } from "bun:test";

import {
  checkoutConversation,
  clearWorkingSet,
  configureWorkingSet,
  peekConversation,
  registerConversation,
  releaseConversation,
  removeConversations,
  sweepWorkingSet,
  workingSetSize,
} from "./working-set";
import type { Conversation } from "../foundation/types";

function conv(id: string): Conversation {
  return {
    id, assistantId: "a1", systemPrompt: null, title: id, messages: [],
    chatSuggestions: [], isPinned: false, createAt: 1, updateAt: 1,
  };
}

// Mutable predicates toggled per test
const flags = {
  generating: new Set<string>(),
  sse: new Set<string>(),
  dirty: new Set<string>(),
  store: new Map<string, Conversation>(),
  loads: 0,
};

beforeEach(() => {
  clearWorkingSet();
  flags.generating.clear();
  flags.sse.clear();
  flags.dirty.clear();
  flags.store.clear();
  flags.loads = 0;
  configureWorkingSet({
    loadConversation: (id) => {
      flags.loads += 1;
      const found = flags.store.get(id);
      return found ? { ...found, messages: [...found.messages] } : undefined;
    },
    isGenerating: (id) => flags.generating.has(id),
    hasSseClients: (id) => flags.sse.has(id),
    hasDirty: (id) => flags.dirty.has(id),
  });
});

const FUTURE = () => Date.now() + 120_000; // lastAccess is Date.now(); use future timestamp to simulate idle

describe("single-instance guarantee", () => {
  test("concurrent checkout returns same instance and loads once", () => {
    flags.store.set("c1", conv("c1"));
    const a = checkoutConversation("c1");
    const b = checkoutConversation("c1");
    expect(a).toBe(b!);
    expect(flags.loads).toBe(1);
  });

  test("missing conversation returns undefined and is not registered", () => {
    expect(checkoutConversation("nope")).toBeUndefined();
    expect(workingSetSize()).toBe(0);
  });

  test("checkout after register returns registered instance without loading", () => {
    const c = conv("new1");
    registerConversation(c);
    expect(checkoutConversation("new1")).toBe(c);
    expect(flags.loads).toBe(0);
  });
});

describe("four sweep conditions", () => {
  function residentIdle(id: string) {
    flags.store.set(id, conv(id));
    checkoutConversation(id);
    releaseConversation(id);
  }

  test("never sweeps when refs > 0 (long await window)", () => {
    flags.store.set("c1", conv("c1"));
    checkoutConversation("c1"); // intentionally not released
    expect(sweepWorkingSet(FUTURE())).toBe(0);
    expect(peekConversation("c1")).toBeDefined();
  });

  test("does not sweep while generating", () => {
    residentIdle("c1");
    flags.generating.add("c1");
    expect(sweepWorkingSet(FUTURE())).toBe(0);
  });

  test("does not sweep with active SSE clients", () => {
    residentIdle("c1");
    flags.sse.add("c1");
    expect(sweepWorkingSet(FUTURE())).toBe(0);
  });

  test("does not sweep when dirty", () => {
    residentIdle("c1");
    flags.dirty.add("c1");
    expect(sweepWorkingSet(FUTURE())).toBe(0);
  });

  test("does not sweep within idle grace; sweeps once expired and all 4 conditions hold", () => {
    residentIdle("c1");
    expect(sweepWorkingSet(Date.now())).toBe(0); // within 60s grace period
    expect(sweepWorkingSet(FUTURE())).toBe(1);
    expect(peekConversation("c1")).toBeUndefined();
    // Reloads on checkout after eviction
    expect(checkoutConversation("c1")).toBeDefined();
    expect(flags.loads).toBe(2);
  });
});

describe("register and invalidate", () => {
  test("re-registering same id replaces instance (import overwrite)", () => {
    const oldC = conv("c1");
    registerConversation(oldC);
    const newC = { ...conv("c1"), title: "imported" };
    registerConversation(newC);
    expect(peekConversation("c1")!.title).toBe("imported");
  });

  test("removeConversations / clearWorkingSet", () => {
    registerConversation(conv("c1"));
    registerConversation(conv("c2"));
    removeConversations(["c1"]);
    expect(peekConversation("c1")).toBeUndefined();
    expect(peekConversation("c2")).toBeDefined();
    clearWorkingSet();
    expect(workingSetSize()).toBe(0);
  });

  test("release on unregistered id does not throw; refs never negative", () => {
    releaseConversation("ghost");
    flags.store.set("c1", conv("c1"));
    checkoutConversation("c1");
    releaseConversation("c1");
    releaseConversation("c1"); // extra release
    expect(sweepWorkingSet(FUTURE())).toBe(1); // refs stays at 0, eligible for sweep
  });
});
