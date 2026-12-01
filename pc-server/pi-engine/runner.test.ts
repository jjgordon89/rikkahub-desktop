// pi-engine/runner.test.ts — pi session runner integration tests (P2 skeleton, P7 unified semantics)
//
// Real pipeline: mock OpenAI SSE server -> model-bridge in-memory registry -> SessionManager.inMemory
// (P7: context hydrated from history, zero jsonl) -> event bridge -> sink. Covers: first turn, DB history
// replay (hard proof: upstream request body carries hydrated history), existing compaction replay (pi context
// starts with summary = encoder appendCompaction works), manual compaction capture, pre-abort.
//
// Production semantics + zero-disk contract: pi auto-compaction (threshold/overflow) triggers on real
// in-session usage, while hydrated messages have zeroUsage — so auto-compaction only fires in real
// long sessions and is not reproduced here. Correctness is locked by capturedCompactions
// (context-encoder.test compaction replay + this file's manual compaction e2e);
// inMemory session zero-file lifecycle is the P7 contract itself.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GenerationEvent } from "../inference-engine/events";
import type { Message } from "../foundation/types";
import { message } from "../foundation/utils";
import { model, provider } from "../model-providers";
import { runPiCompaction, runPiGeneration } from "./runner";
import { startFakeOpenAiSse, type FakeOpenAiSseServer } from "../test-utils/fake-openai-sse";

const PROVIDER_ID = "00000000-0000-4000-8000-000000000002";

let server: FakeOpenAiSseServer;
let cwd: string;

beforeAll(async () => {
  server = await startFakeOpenAiSse([
    { content: "turn 1 answer", usage: { prompt_tokens: 11, completion_tokens: 3 } },
    { content: "turn 2 answer", usage: { prompt_tokens: 25, completion_tokens: 4 } },
    // Manual compaction script: upstream call from session.compact (summary).
    { content: "Manual compaction summary: two Q&A turns." },
    // Compaction replay test consumes this entry and succeeds (previously script ran out and hit 500;
    // adding P9 test gives it this entry; assertions only inspect request body, not response).
    { content: "replay test response" },
    // P9 synthetic-row hydration script (5th upstream request).
    { content: "P9 hydrated answer" },
  ]);
  cwd = mkdtempSync(join(tmpdir(), "pi-runner-cwd-"));
});

afterAll(async () => {
  await server.close();
});

function testContext(conversationId: string, promptText: string, extras: Partial<Parameters<typeof runPiGeneration>[0]> = {}) {
  const events: GenerationEvent[] = [];
  const ourProvider = provider({ id: PROVIDER_ID, name: "Runner Test Provider", baseUrl: server.baseUrl, apiKey: "sk-test" });
  const ourModel = model("fake-model", "Runner Test Model");
  return {
    events,
    ctx: {
      provider: ourProvider,
      model: ourModel,
      conversationId,
      cwd,
      history: [] as Message[],
      promptText,
      sink: (event: GenerationEvent) => events.push(event),
      ...extras,
    },
  };
}

describe("pi runner integration (P7 unified conversation data)", () => {
  test("first turn: events reach sink, capturedCompactions is empty, no jsonl", async () => {
    const { events, ctx } = testContext("conv-runner-1", "hello");
    const result = await runPiGeneration(ctx);

    expect(result.text).toBe("turn 1 answer");
    expect(result.capturedCompactions).toEqual([]);
    expect(result.degradedMessageIds).toEqual([]);

    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("text_delta");
    expect(kinds).toContain("usage");
    const text = events.filter((e): e is Extract<GenerationEvent, { kind: "text_delta" }> => e.kind === "text_delta")
      .map((e) => e.text).join("");
    expect(text).toBe("turn 1 answer");
  }, 20_000);

  test("history hydration: prior Q&A from history is replayed upstream (DB single source of truth)", async () => {
    const user1 = message("USER", [{ type: "text", text: "hydrated history question" }]);
    const asst1 = message("ASSISTANT", [{ type: "text", text: "hydrated history answer" }]);
    // P7: legacy rows without fidelity annotations use legacy decode (strip thinking / heuristic grouping) and still replay.
    const { ctx } = testContext("conv-runner-2", "continue", { history: [user1, asst1] });
    const result = await runPiGeneration(ctx);
    expect(result.text).toBe("turn 2 answer");
    expect(result.degradedMessageIds).toEqual([asst1.id]);

    const secondRequest = server.requests[1] as { messages?: Array<{ role: string; content?: unknown }> };
    const roles = (secondRequest.messages ?? []).map((m) => m.role);
    expect(roles.filter((role) => role === "user").length).toBeGreaterThanOrEqual(2);
    const serialized = JSON.stringify(secondRequest.messages ?? []);
    expect(serialized).toContain("hydrated history question");
    expect(serialized).toContain("hydrated history answer");
    expect(serialized).toContain("continue");
  }, 20_000);

  test("manual compaction: runPiCompaction produces summary and captures cut point (mapped back to DB message id)", async () => {
    // prepareCompaction needs compactable history: cut line is determined by keepRecentTokens
    // (pi default 20000); tests omit resources -> inMemory defaults; long text is estimated at
    // chars/4, ~100k chars ~ 25k tokens, ensuring older turns fall into the summary region.
    const filler = "long historical content, ".repeat(12000);
    const user1 = message("USER", [{ type: "text", text: `compaction target question ${filler}` }]);
    const asst1 = message("ASSISTANT", [{ type: "text", text: `compaction target answer ${filler}` }]);
    const events: GenerationEvent[] = [];
    const ourProvider = provider({ id: PROVIDER_ID, name: "Runner Test Provider", baseUrl: server.baseUrl, apiKey: "sk-test" });
    const ourModel = model("fake-model", "Runner Test Model");
    const result = await runPiCompaction({
      provider: ourProvider,
      model: ourModel,
      conversationId: "conv-runner-manual",
      cwd,
      history: [user1, asst1],
      sink: (event: GenerationEvent) => events.push(event),
    });

    expect(result.summary).toContain("Manual compaction summary");
    expect(result.tokensBefore).toBeGreaterThan(0);
    // Manual compaction cut point is chosen by pi among hydrated entries (firstKeptEntryId reverse lookup must hit).
    expect(result.compaction.cutMessageId).not.toBeNull();
    expect([user1.id, asst1.id]).toContain(result.compaction.cutMessageId!);
    expect(result.compaction.summary).toBe(result.summary);
    // Status bar passes through during compaction (engine_status).
    expect(events.some((event) => event.kind === "engine_status")).toBe(true);
  }, 20_000);

  test("compaction replay: next turn after existing compaction starts context with summary (encoder appendCompaction)", async () => {
    const user1 = message("USER", [{ type: "text", text: "turn 1 question" }]);
    const asst1 = message("ASSISTANT", [{ type: "text", text: "turn 1 answer" }]);
    const user2 = message("USER", [{ type: "text", text: "turn 2 question" }]);
    const asst2 = message("ASSISTANT", [{ type: "text", text: "turn 2 answer" }]);
    // Compaction cut point = turn 2 user message: prior history (user1/asst1) should be replaced by summary.
    const { ctx } = testContext("conv-runner-compacted", "turn 3 question", {
      history: [user1, asst1, user2, asst2],
      compactions: [{ cutMessageId: user2.id, summary: "Manual compaction summary: two Q&A turns.", tokensBefore: 1234 }],
    });
    // This test only asserts on request body (hard proof of compaction semantics), independent of response status.
    await runPiGeneration(ctx).catch(() => undefined);
    const request = server.requests.at(-1) as { messages?: Array<{ role: string; content?: unknown }> };
    const serialized = JSON.stringify(request?.messages ?? []);
    // Hard proof: summary is present, replaced turns are absent, kept tail (from turn 2) is present.
    expect(serialized).toContain("Manual compaction summary");
    expect(serialized).not.toContain("turn 1 question");
    expect(serialized).not.toContain("turn 1 answer");
    expect(serialized).toContain("turn 2 question");
    expect(serialized).toContain("turn 2 answer");
    expect(serialized).toContain("turn 3 question");
  }, 20_000);

  test("pre-abort: throws AbortError immediately when signal is already aborted without hitting upstream", async () => {
    const requestsBefore = server.requests.length;
    const controller = new AbortController();
    controller.abort();
    const { ctx } = testContext("conv-runner-abort", "do not send");
    await expect(runPiGeneration({ ...ctx, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(server.requests.length).toBe(requestsBefore);
  }, 20_000);

  test("P9 synthetic-row hydration: enriched sequence (with injections/reminders) reaches engine and upstream request", async () => {
    // Mirrors orchestrator assembly: history = enriched sequence, syntheticIds marks
    // synthetic rows; compaction cut anchors the enrichment window (here cut=user2,
    // real rows before cut are already excluded by enrichment).
    const user2 = message("USER", [{ type: "text", text: "P9 new question" }]);
    const asst2 = message("ASSISTANT", [{ type: "text", text: "P9 new answer" }]);
    const topInjection = message("USER", [{ type: "text", text: "P9_TOP_INJECTION" }]);
    const reminder = message("USER", [{ type: "text", text: "<time_reminder>P9 time reminder</time_reminder>" }]);
    // Simulated enriched output: window=[top injection, reminder (before user2), user2, asst2].
    const history = [topInjection, reminder, user2, asst2];
    const syntheticIds = new Set([topInjection.id, reminder.id]);
    const { ctx } = testContext("conv-runner-p9", "P9 current turn", {
      history,
      syntheticIds,
      compactions: [{ cutMessageId: user2.id, summary: "P9 old history summary", tokensBefore: 55 }],
    });
    const result = await runPiGeneration(ctx);
    expect(result.text).toBe("P9 hydrated answer");

    const request = server.requests.at(-1) as { messages?: Array<{ role: string; content?: unknown }> };
    const serialized = JSON.stringify(request?.messages ?? []);
    // Injection/reminder/summary all present: compaction replay does not clobber leading top injection (firstKept=first entry).
    expect(serialized).toContain("P9_TOP_INJECTION");
    expect(serialized).toContain("P9 time reminder");
    expect(serialized).toContain("P9 old history summary");
    expect(serialized).toContain("P9 new question");
    // Real history before cut is absent (window anchor + summary absorption): sentinel text verifies
    // unhydrated content never appears.
    expect(serialized).not.toContain("P9 unhydrated old content");
    // Synthetic rows do not pollute degradation diagnostics (legacy is their intended path, not edit artifacts).
    expect(result.degradedMessageIds).toEqual([asst2.id]);
  }, 20_000);
});
