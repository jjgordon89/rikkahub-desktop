// pi-engine/runner-steering.test.ts — pi engine steering turn-boundary lock
//
// Locks:
// - onSteerBoundary is called only at pi turn_end (never polled while streaming);
// - returned steer texts enter the next upstream request all at once (steeringMode=all);
// - runner return text switches to the current segment (excluding the first segment).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GenerationEvent } from "../inference-engine/events";
import type { Message } from "../foundation/types";
import { model, provider } from "../model-providers";
import { runPiGeneration } from "./runner";
import { startFakeOpenAiSse, type FakeOpenAiSseServer } from "../test-utils/fake-openai-sse";

const PROVIDER_ID = "00000000-0000-4000-8000-00000000000a";

let server: FakeOpenAiSseServer;
let cwd: string;
/** Whether boundary was called during turn 1 upstream response (beforeRespond) — must be false. */
let boundaryCallsDuringFirstStream = 0;
let boundaryCalls = 0;
/** Queued steer messages arriving during turn 1, drained in one batch at boundary. */
let pending: string[] = [];

beforeAll(async () => {
  server = await startFakeOpenAiSse([
    {
      content: "First segment body",
      beforeRespond: () => {
        boundaryCallsDuringFirstStream = boundaryCalls;
        pending = ["Steer one", "Steer two"];
      },
    },
    { content: "Second segment body" },
  ]);
  cwd = mkdtempSync(join(tmpdir(), "pi-runner-steer-"));
});

afterAll(async () => {
  await server.close();
});

describe("pi runner steering turn boundary", () => {
  test("triggers boundary only at turn_end, injects batch into next turn, returns current segment", async () => {
    const events: GenerationEvent[] = [];
    const ourProvider = provider({ id: PROVIDER_ID, name: "Steer Provider", baseUrl: server.baseUrl, apiKey: "sk-test" });
    const ourModel = model("fake-model", "Steer Model");
    const result = await runPiGeneration({
      provider: ourProvider,
      model: ourModel,
      conversationId: "conv-runner-steer",
      cwd,
      history: [] as Message[],
      promptText: "Start",
      sink: (event) => events.push(event),
      onSteerBoundary: () => {
        boundaryCalls += 1;
        const taken = pending;
        pending = [];
        return taken;
      },
    });

    // Boundary is never called while turn 1 is still streaming (not polling).
    expect(boundaryCallsDuringFirstStream).toBe(0);
    // Called once per turn_end (turn 1 injects, turn 2 no-op), no extra calls.
    expect(boundaryCalls).toBe(2);

    // Both steer messages appear in turn 2 upstream request after first assistant message.
    expect(server.requests.length).toBe(2);
    const second = server.requests[1]! as { messages: Array<{ role: string; content: unknown }> };
    const roles = second.messages.map((m) => m.role);
    const texts = second.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
    const firstAssistantIdx = texts.findIndex((t) => t.includes("First segment body"));
    const steerOneIdx = texts.findIndex((t) => t.includes("Steer one"));
    const steerTwoIdx = texts.findIndex((t) => t.includes("Steer two"));
    expect(firstAssistantIdx).toBeGreaterThan(-1);
    expect(steerOneIdx).toBeGreaterThan(firstAssistantIdx);
    expect(steerTwoIdx).toBeGreaterThan(steerOneIdx);
    expect(roles[steerOneIdx]).toBe("user");
    expect(roles[steerTwoIdx]).toBe("user");

    // Returned text reflects current segment (turn 2) only.
    expect(result.text).toBe("Second segment body");
    // Both segments stream through sink (orchestrator routes ai_1 vs ai_2).
    const streamed = events.filter((e): e is Extract<GenerationEvent, { kind: "text_delta" }> => e.kind === "text_delta").map((e) => e.text).join("|");
    expect(streamed).toContain("First segment body");
    expect(streamed).toContain("Second segment body");
  });
});
