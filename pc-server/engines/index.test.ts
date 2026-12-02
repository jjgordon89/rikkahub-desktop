// engines/index.test.ts — Registry routing + adapter contract smoke.
import { describe, expect, test } from "bun:test";
import type { Assistant, Conversation } from "../foundation/types";
import { createEngineRegistry, resolveEngine, type EngineAdapter, type EngineRunContext } from "./index";

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: "c1",
    title: "t",
    assistantId: "a1",
    nodes: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as Conversation;
}

function assistant(overrides: Partial<Assistant> = {}): Assistant {
  return {
    id: "a1",
    name: "Assistant",
    systemPrompt: "",
    ...overrides,
  } as Assistant;
}

function runCtx(conv: Conversation = conversation()): EngineRunContext {
  return {
    conversation: conv,
    target: { node: {} as any, message: {} as any },
    assistant: assistant(),
    provider: {} as any,
    model: {} as any,
    executeTool: async () => ({}) as any,
  };
}

describe("createEngineRegistry / resolveEngine", () => {
  test("registers pi first and chat as fallback with declared semantics", () => {
    const registry = createEngineRegistry({
      chatRun: async () => "chat",
      piRun: async () => "pi",
      piCompact: async () => ({ summary: "", tokensBefore: 0, estimatedTokensAfter: null }),
    });
    expect(registry.map((engine) => engine.kind)).toEqual(["pi", "chat"]);
    expect(registry[0]?.resumeSemantics).toBe("run-and-suspend");
    expect(registry[1]?.resumeSemantics).toBe("pause-resume");
    expect(registry.every((engine) => engine.steering === "boundary")).toBe(true);
  });

  test("resolveEngine returns first matching adapter and falls back to last", () => {
    const early: EngineAdapter = {
      kind: "early",
      matches: () => false,
      resumeSemantics: "pause-resume",
      steering: "none",
      run: async () => "early",
    };
    const mid: EngineAdapter = {
      kind: "mid",
      matches: (conv) => conv.id === "match-me",
      resumeSemantics: "run-and-suspend",
      steering: "boundary",
      run: async () => "mid",
    };
    const fallback: EngineAdapter = {
      kind: "chat",
      matches: () => true,
      resumeSemantics: "pause-resume",
      steering: "boundary",
      run: async () => "chat",
    };
    const registry = [early, mid, fallback];
    expect(resolveEngine(registry, conversation({ id: "match-me" }), assistant()).kind).toBe("mid");
    expect(resolveEngine(registry, conversation({ id: "other" }), assistant()).kind).toBe("chat");
  });

  test("chat adapter always matches and delegates to injected runner", async () => {
    const registry = createEngineRegistry({
      chatRun: async () => "chat-ok",
      piRun: async () => "pi-ok",
      piCompact: async () => ({ summary: "s", tokensBefore: 1, estimatedTokensAfter: 1 }),
    });
    const chat = registry[1]!;
    expect(chat.kind).toBe("chat");
    expect(chat.matches(conversation(), assistant())).toBe(true);
    expect(await chat.run(runCtx(), () => {})).toBe("chat-ok");
  });

  test("without workspace runtime, resolveEngine falls through to chat", () => {
    const registry = createEngineRegistry({
      chatRun: async () => "chat",
      piRun: async () => "pi",
      piCompact: async () => ({ summary: "", tokensBefore: 0, estimatedTokensAfter: null }),
    });
    // Fresh conversation has no workspace binding, so pi.matches is false and chat wins.
    expect(resolveEngine(registry, conversation(), assistant()).kind).toBe("chat");
  });
});
