// conversations/pi-route.test.ts — generateAnswer engine routing E2E (P3/P7)
//
// Locks three orchestrator invariants (observed via DB rows since P7):
//   1) Workspace conversation -> pi engine: answer in parts, pi-fidelity annotation, DB history replay, engineCompactions field;
//   2) Non-workspace conversation -> chat engine (zero pi traces);
//   3) Approval API E2E: stays alive while pending, POST tool-approval unblocks in-place without re-triggering.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-piroute-test-"));

const conversations = await import("./index");
const { configureWorkingSet, registerConversation } = await import("./working-set");
const { getConversationMeta } = await import("./read-queries");
const { compressing, generating } = await import("./generation-state");
const { compactEngineConversation, generateAnswer, resolveEngineForConversation } = await import("./orchestrator");
const ws = await import("../workspace");
const { defaultAssistant } = await import("../assistants");
const { defaultState } = await import("../app-config/defaults");
const { setState, state } = await import("../persistence/json-store");
// Destructured state freezes at import time; use jsonStore.state for live reads.
const jsonStore = await import("../persistence/json-store");
const { model, provider } = await import("../model-providers");
const { pendingToolApprovalCount } = await import("../inference-engine/approval-gate");
const { handleConversationRoutes } = await import("../api/handlers/conversations");
const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");

import type { Conversation, State } from "../foundation/types";
import type { FakeOpenAiSseServer, FakeSseTurn } from "../test-utils/fake-openai-sse";
import { DEFAULT_OUTPUT_TOKENS } from "../model-providers/request-dialect";

const priorState = state;
const db = conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: (convId) => {
    const meta = getConversationMeta(db, convId);
    if (!meta) return undefined;
    meta.messages = conversations.loadConversationNodesFromDb(db, convId);
    return meta;
  },
  isGenerating: (id) => generating.has(id),
  hasSseClients: () => false,
  hasDirty: () => false,
});

const servers: FakeOpenAiSseServer[] = [];
afterAll(async () => {
  setState(priorState);
  await Promise.all(servers.map((server) => server.close()));
});

/** Per-test isolated fake upstream and state. reasoningModel adds REASONING ability;
 *  maxTokens/systemPrompt configure the assistant for cross-engine dialect parity tests. */
async function installUpstream(turns: FakeSseTurn[], opts?: { reasoningModel?: boolean; maxTokens?: number; systemPrompt?: string; reasoningLevel?: string }) {
  const server = await startFakeOpenAiSse(turns);
  servers.push(server);
  const ourModel = model("fake-model", "Route Test Model");
  if (opts?.reasoningModel) ourModel.abilities.push("REASONING");
  const ourProvider = provider({
    id: crypto.randomUUID(),
    name: "Route Test Provider",
    baseUrl: server.baseUrl,
    apiKey: "sk-test",
    enabled: true,
    models: [ourModel],
  });
  const next = defaultState();
  next.settings.assistantId = "a1";
  next.settings.assistants = [{
    ...defaultAssistant(),
    id: "a1",
    name: "route-e2e",
    ...(opts?.maxTokens != null ? { maxTokens: opts.maxTokens } : {}),
    ...(opts?.systemPrompt != null ? { systemPrompt: opts.systemPrompt } : {}),
    ...(opts?.reasoningLevel != null ? { reasoningLevel: opts.reasoningLevel } : {}),
  }];
  next.settings.providers = [ourProvider];
  next.settings.chatModelId = ourModel.id;
  // Disable background title/suggestion tasks so tests focus on main generation.
  next.settings.fastModelId = "";
  setState(next as State);
  return server;
}

let seq = 0;
/** Append a USER message node (turn 2 prompt) and return it. */
function appendUserNode(conversation: Conversation, text: string) {
  const msg = {
    id: `piroute-m-u${seq}-${conversation.messages.length}`,
    role: "USER",
    parts: [{ type: "text", text }],
    annotations: [],
    createdAt: new Date().toISOString(),
    finishedAt: null,
    translation: null,
  };
  conversation.messages.push({ id: `piroute-n-u${seq}-${conversation.messages.length}`, selectIndex: 0, messages: [msg] } as never);
  return msg as unknown as Conversation["messages"][number]["messages"][number];
}

function seedConversation(workspaceId: string | null): Conversation {
  seq += 1;
  const now = Date.now();
  const conversation = {
    id: `piroute-conv-${seq}`,
    assistantId: "a1",
    systemPrompt: null,
    title: `Named Conversation ${seq}`,
    messages: [
      {
        id: `piroute-n-${seq}`,
        selectIndex: 0,
        messages: [
          {
            id: `piroute-m-${seq}`,
            role: "USER",
            parts: [{ type: "text", text: "Please do the work" }],
            annotations: [],
            createdAt: new Date(now).toISOString(),
            finishedAt: null,
            translation: null,
          },
        ],
      },
    ],
    chatSuggestions: [],
    isPinned: false,
    createAt: now,
    updateAt: now,
    ...(workspaceId ? { workspaceId } : {}),
  } as unknown as Conversation;
  conversations.persistConversation(conversation);
  registerConversation(conversation);
  return conversation;
}

function lastAssistantMessage(conversation: Conversation) {
  const node = conversation.messages[conversation.messages.length - 1]!;
  return node.messages[node.selectIndex] ?? node.messages[0]!;
}

function partsText(conversation: Conversation): string {
  return (lastAssistantMessage(conversation).parts as Array<{ type?: string; text?: string }>)
    .filter((part) => part?.type === "text")
    .map((part) => part.text ?? "")
    .join("");
}

async function waitUntil(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("generateAnswer P3 routing", () => {
  test("workspace conversation uses pi engine: parts, pi-fidelity annotation, DB history replay", async () => {
    const server = await installUpstream([{ content: "Workspace answer" }, { content: "Turn 2 workspace answer" }]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-pi" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);

    const answer = lastAssistantMessage(conversation);
    expect(partsText(conversation)).toContain("Workspace answer");
    expect(answer.finishedAt).not.toBeNull();
    // P7: pi-fidelity annotation stored on assistant message for lossless replay.
    const fidelity = (answer.annotations ?? []).find(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "pi-fidelity",
    ) as { messages?: unknown } | undefined;
    expect(Array.isArray(fidelity?.messages)).toBe(true);
    // P7/T3: engineCompactions field initialized (null when no compaction occurred).
    expect(conversation.engineCompactions ?? null).toBeNull();
    expect(getConversationMeta(db, conversation.id)?.engineCompactions ?? null).toBeNull();
    expect(generating.has(conversation.id)).toBe(false);

    // Turn 2 upstream request must include turn 1 prompt and answer rebuilt from DB.
    appendUserNode(conversation, "Continue working");
    await generateAnswer(conversation);
    expect(partsText(conversation)).toContain("Turn 2 workspace answer");
    const secondRequest = server.requests[1] as { messages?: Array<{ role: string; content?: unknown }> };
    const serialized = JSON.stringify(secondRequest?.messages ?? []);
    expect(serialized).toContain("Please do the work");
    expect(serialized).toContain("Workspace answer");
    expect(serialized).toContain("Continue working");
  }, 30_000);

  test("reasoning model workspace request: system role + max_tokens (2.0.0 beta regression)", async () => {
    // Regression: third-party OpenAI-compatible endpoints with REASONING models must receive
    // role='system' (not 'developer') and max_tokens (not max_completion_tokens).
    const server = await installUpstream([{ content: "Reasoning workspace answer" }], { reasoningModel: true });
    const workspace = ws.createWorkspace({ type: "managed", name: "route-reasoning-role" });
    const conversation = seedConversation(workspace.id);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("Reasoning workspace answer");
    const request = server.requests[0] as {
      messages?: Array<{ role?: string }>;
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    const roles = (request?.messages ?? []).map((item) => item.role ?? "");
    expect(roles.length).toBeGreaterThan(0);
    expect(roles).toContain("system");
    expect(roles).not.toContain("developer");
    expect(request?.max_completion_tokens).toBeUndefined();
    // Lock exact max_tokens value to DEFAULT_OUTPUT_TOKENS via requiredOutputCap.
    expect(request?.max_tokens).toBe(DEFAULT_OUTPUT_TOKENS);
  }, 30_000);

  test("cross-engine dialect parity: chat and pi send identical system role, cap field, and cap value (T4.7)", async () => {
    // Layer 3 parity regression: same assistant config drives both chat and pi against the same fake upstream.
    const server = await installUpstream(
      [{ content: "Chat answer" }, { content: "Pi answer" }],
      { reasoningModel: true, maxTokens: 1024, systemPrompt: "Parity test system prompt", reasoningLevel: "MAX" },
    );
    const chatConversation = seedConversation(null);
    await generateAnswer(chatConversation);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-dialect-parity" });
    const piConversation = seedConversation(workspace.id);
    await generateAnswer(piConversation);

    expect(partsText(chatConversation)).toContain("Chat answer");
    expect(partsText(piConversation)).toContain("Pi answer");
    expect(server.requests.length).toBe(2);
    for (const request of server.requests as Array<{
      messages?: Array<{ role?: string }>;
      max_tokens?: number;
      max_completion_tokens?: number;
      reasoning_effort?: string;
      store?: boolean;
    }>) {
      const roles = (request.messages ?? []).map((item) => item.role ?? "");
      expect(roles).toContain("system");
      expect(roles).not.toContain("developer");
      expect(request.max_completion_tokens).toBeUndefined();
      expect(request.max_tokens).toBe(1024);
      // Effort parity: MAX maps identically on both engines.
      expect(request.reasoning_effort).toBe("max");
      // Store parity: neither engine sends store.
      expect(request.store).toBeUndefined();
    }
  }, 30_000);

  test("omits output cap field on OpenAI-compatible chat engine when assistant maxTokens is unset", async () => {
    // Omit optional cap fields when unset so server defaults apply (matches Android ChatCompletionsAPI.kt).
    const server = await installUpstream([{ content: "Unbounded config answer" }]);
    const conversation = seedConversation(null);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("Unbounded config answer");
    const request = server.requests[0] as { max_tokens?: number; max_completion_tokens?: number };
    expect(request.max_tokens).toBeUndefined();
    expect(request.max_completion_tokens).toBeUndefined();
  }, 30_000);

  test("non-workspace conversation uses chat engine with zero pi traces", async () => {
    const server = await installUpstream([{ content: "Chat answer" }]);
    const conversation = seedConversation(null);
    await generateAnswer(conversation);

    expect(partsText(conversation)).toContain("Chat answer");
    // P7/T3: chat conversations have no engineCompactions or pi-fidelity annotations.
    expect(conversation.engineCompactions).toBeUndefined();
    const answer = lastAssistantMessage(conversation);
    expect((answer.annotations ?? []).some(
      (item) => typeof item === "object" && item !== null && (item as { type?: unknown }).type === "pi-fidelity",
    )).toBe(false);
    // Chat engine sends system prompt directly in messages.
    expect(server.requests.length).toBe(1);
  }, 30_000);

  test("approval API E2E: unblocks pending in-place without re-triggering, writes file", async () => {
    const server = await installUpstream([
      { toolCalls: [{ id: "tc-route-w", name: "write", arguments: JSON.stringify({ path: "gated.txt", content: "via-api" }) }] },
      { content: "Write complete" },
    ]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-approval" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "confirm_each" });
    const conversation = seedConversation(workspace.id);

    const generation = generateAnswer(conversation);
    await waitUntil(() => pendingToolApprovalCount() === 1);

    const url = new URL(`http://localhost/api/conversations/${conversation.id}/tool-approval`);
    const response = await handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: "tc-route-w", approved: true }),
      }),
      url,
      `conversations/${conversation.id}/tool-approval`,
    );
    expect(response?.status).toBe(202);
    expect(await response?.json()).toEqual({ status: "accepted" });

    await generation;
    expect(readFileSync(join(workspace.root, "gated.txt"), "utf-8")).toBe("via-api");
    expect(partsText(conversation)).toContain("Write complete");
    // Only 2 upstream turns (tool turn + final turn), proving no re-trigger.
    expect(server.requests.length).toBe(2);
    const toolPart = (lastAssistantMessage(conversation).parts as Array<Record<string, unknown>>)
      .find((part) => part.type === "tool" && part.toolCallId === "tc-route-w") as
      | { approvalState?: { type?: string } }
      | undefined;
    expect(toolPart?.approvalState?.type).toBe("approved");
    expect(pendingToolApprovalCount()).toBe(0);
    expect(generating.has(conversation.id)).toBe(false);
  }, 30_000);
});

describe("single-source engine routing (approval/compaction)", () => {
  test("resolveEngineForConversation: workspace -> pi, normal -> chat fallback", async () => {
    await installUpstream([{ content: "unused" }]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-resolve" });

    // Lock resumeSemantics and compact declarations for both engines.
    const piAdapter = resolveEngineForConversation(seedConversation(workspace.id));
    expect(piAdapter.kind).toBe("pi");
    expect(piAdapter.resumeSemantics).toBe("run-and-suspend");
    expect(typeof piAdapter.compact).toBe("function");
    // Both engines declare boundary steering.
    expect(piAdapter.steering).toBe("boundary");

    const chatAdapter = resolveEngineForConversation(seedConversation(null));
    expect(chatAdapter.kind).toBe("chat");
    expect(chatAdapter.resumeSemantics).toBe("pause-resume");
    expect(chatAdapter.compact).toBeUndefined();
    expect(chatAdapter.steering).toBe("boundary");
  }, 30_000);

  test("compactEngineConversation: normal returns null, workspace routes to pi compaction", async () => {
    await installUpstream([{ content: "unused" }]);
    // chat has no native compact -> returns null (caller falls back to UI history compaction).
    expect(await compactEngineConversation(seedConversation(null), "")).toBeNull();

    // Workspace conversation routes to pi session.compact; short context throws before any upstream request.
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact" });
    const conversation = seedConversation(workspace.id);
    await expect(compactEngineConversation(conversation, "")).rejects.toThrow("Conversation context is too short");

    // Endpoint returns 400 + errorCode for frontend i18n lookup.
    registerConversation(conversation);
    const url = new URL(`http://localhost/api/conversations/${conversation.id}/compress`);
    const response = await handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ additionalPrompt: "" }),
      }),
      url,
      `conversations/${conversation.id}/compress`,
    );
    expect(response?.status).toBe(400);
    const body = (await response?.json()) as { error: string; errorCode?: string };
    expect(body.errorCode).toBe("compact_context_too_short");
    expect(body.error).toContain("Conversation context is too short");
  }, 30_000);

  test("compactEngineConversation: large conversation over keepRecentTokens compacts and returns summary", async () => {
    // Seed multi-turn history well over keepRecentTokens so pi session.compact calls upstream.
    // Two scripted responses cover both main summary and optional split-turn prefix summary.
    const server = await installUpstream([
      { content: "Compacted summary of earlier history." },
      { content: "Compacted summary of earlier history." },
    ]);
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-large" });
    const conversation = seedConversation(workspace.id);
    // 6 turns of ~20k chars each (~60k tokens total, well above budget).
    for (let round = 0; round < 6; round++) {
      const filler = `Turn ${round} long history. `.repeat(1000);
      appendUserNode(conversation, filler);
      conversation.messages.push({
        id: `piroute-n-a${seq}-${conversation.messages.length}`,
        selectIndex: 0,
        messages: [{
          id: `piroute-m-a${seq}-${conversation.messages.length}`,
          role: "ASSISTANT",
          parts: [{ type: "text", text: filler }],
          annotations: [],
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          translation: null,
        }],
      } as never);
    }
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(result!.engine).toBe("pi");
    expect(result!.summary).toContain("Compacted summary of earlier history");
    expect(result!.tokensBefore).toBeGreaterThan(20_000);
    // Summary request reached upstream (1 or 2 calls if split turn).
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    // Compaction annotation lands on the latest message at compaction time.
    const tail = conversation.messages.at(-1)!;
    expect(tail.messages[tail.selectIndex].annotations).toContainEqual({ type: "compaction_boundary" });
  }, 60_000);
});

// Shared compaction model: configured compressModelId applies to all engines including pi.
describe("shared compaction model (summarizer assembly)", () => {
  function fillLargeHistory(conversation: Conversation) {
    // Well above MANUAL_COMPACT_KEEP_RECENT_TOKENS=2000.
    for (let round = 0; round < 6; round++) {
      const filler = `Turn ${round} long history. `.repeat(1000);
      appendUserNode(conversation, filler);
      conversation.messages.push({
        id: `piroute-n-a${seq}-${conversation.messages.length}`,
        selectIndex: 0,
        messages: [{
          id: `piroute-m-a${seq}-${conversation.messages.length}`,
          role: "ASSISTANT",
          parts: [{ type: "text", text: filler }],
          annotations: [],
          createdAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          translation: null,
        }],
      } as never);
    }
  }

  test("configured compress model -> all pi summary requests use compress model", async () => {
    const server = await installUpstream([
      { content: "Summary from compress model." },
      { content: "Summary from compress model." },
    ]);
    // Second model on same provider as shared compress model.
    const compressModel = model("compress-model", "Compress Model");
    jsonStore.state.settings.providers[0]!.models.push(compressModel);
    jsonStore.state.settings.compressModelId = compressModel.id;
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-summarizer" });
    const conversation = seedConversation(workspace.id);
    fillLargeHistory(conversation);
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(result!.summary).toContain("Summary from compress model");
    // All upstream summary requests use the compress model.
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    for (const request of server.requests) {
      expect(request.model).toBe("compress-model");
    }
  }, 60_000);

  test("unmappable compress model (custom completions path) -> falls back to conversation model", async () => {
    const server = await installUpstream([
      { content: "Summary from conversation model." },
      { content: "Summary from conversation model." },
    ]);
    // Provider with custom chatCompletionsPath is rejected by pi mapping -> falls back to conversation model.
    const unmappable = model("unmappable-model", "Custom Path Model");
    jsonStore.state.settings.providers.push(provider({
      id: crypto.randomUUID(),
      name: "Custom Path Provider",
      baseUrl: server.baseUrl,
      apiKey: "sk-test",
      enabled: true,
      chatCompletionsPath: "/v1/custom/completions",
      models: [unmappable],
    }));
    jsonStore.state.settings.compressModelId = unmappable.id;
    const workspace = ws.createWorkspace({ type: "managed", name: "route-compact-fallback" });
    const conversation = seedConversation(workspace.id);
    fillLargeHistory(conversation);
    const result = await compactEngineConversation(conversation, "");
    expect(result).not.toBeNull();
    expect(server.requests.length).toBeGreaterThanOrEqual(1);
    for (const request of server.requests) {
      expect(request.model).toBe("fake-model");
    }
  }, 60_000);
});

// Server-authoritative compaction status + keep-count degradation for short-but-long conversations.
describe("server-authoritative compaction state + keep-count degradation", () => {
  async function postCompress(conversationId: string, body: object = {}) {
    const url = new URL(`http://localhost/api/conversations/${conversationId}/compress`);
    return handleConversationRoutes(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      url,
      `conversations/${conversationId}/compress`,
    );
  }

  test("chat mode few-but-long conversation: degrades to keeping half when below default 32", async () => {
    await installUpstream([{ content: "Compacted summary of earlier history." }]);
    const conversation = seedConversation(null);
    // 6 long messages (fewer than default 32) -> degrades to keeping half.
    for (let round = 0; round < 5; round++) {
      appendUserNode(conversation, `Turn ${round} very long message. `.repeat(500));
    }
    const response = await postCompress(conversation.id);
    expect(response?.status).toBe(200);
    const body = (await response?.json()) as { status: string };
    expect(body.status).toBe("compressed");
    // Keeps floor(6/2)=3 verbatim + 1 summary = 4 message nodes.
    expect(conversation.messages.length).toBe(4);
    const summaryMessage = conversation.messages[0].messages[0];
    expect(JSON.stringify(summaryMessage.parts)).toContain("Compacted summary of earlier history");
    // Compaction annotation lands on the latest message only.
    const tailMessage = conversation.messages.at(-1)!.messages[0];
    expect(tailMessage.annotations).toContainEqual({ type: "compaction_boundary" });
    expect(summaryMessage.annotations ?? []).not.toContainEqual({ type: "compaction_boundary" });
    // Compaction state cleared in finally.
    expect(compressing.has(conversation.id)).toBe(false);
  }, 30_000);


  test("persistence guard: new message written during summary -> aborts compaction without losing messages", async () => {
    // Regression: abort compaction if messages mutated during summary generation.
    let conversation!: Conversation;
    await installUpstream([{
      content: "Compacted summary of earlier history.",
      // Inject a concurrent message while summary request is in flight.
      beforeRespond: () => {
        appendUserNode(conversation, "Message written during compaction");
      },
    }]);
    conversation = seedConversation(null);
    for (let round = 0; round < 5; round++) {
      appendUserNode(conversation, `Turn ${round} history. `.repeat(200));
    }
    const lengthBefore = conversation.messages.length;

    const response = await postCompress(conversation.id);
    expect(response?.status).toBe(400);
    const body = (await response?.json()) as { error: string };
    expect(body.error).toContain("Conversation changed during compaction");
    // Original history + concurrent message preserved; no summary node written.
    expect(conversation.messages.length).toBe(lengthBefore + 1);
    const tail = conversation.messages.at(-1)!.messages[0];
    expect(JSON.stringify(tail.parts)).toContain("Message written during compaction");
    expect(JSON.stringify(conversation.messages[0].messages[0].parts)).not.toContain("Compacted summary");
    // Compaction state cleared in finally.
    expect(compressing.has(conversation.id)).toBe(false);
  }, 30_000);

  test("sidebar busy indicator: isGenerating is true while compacting", async () => {
    await installUpstream([{ content: "unused" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const url = new URL("http://localhost/api/conversations");
      const response = await handleConversationRoutes(new Request(url), url, "conversations");
      expect(response?.status).toBe(200);
      const list = (await response?.json()) as { id: string; isGenerating: boolean }[];
      expect(list.find((item) => item.id === conversation.id)?.isGenerating).toBe(true);
    } finally {
      compressing.delete(conversation.id);
    }
  });

  test("concurrency guard: second compress while compacting returns 409 + errorCode", async () => {
    await installUpstream([{ content: "unused" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const response = await postCompress(conversation.id);
      expect(response?.status).toBe(409);
      const body = (await response?.json()) as { errorCode?: string };
      expect(body.errorCode).toBe("compress_in_progress");
    } finally {
      compressing.delete(conversation.id);
    }
  });

  test("SSE connect snapshot: emits engine-status busy frame while compacting", async () => {
    await installUpstream([{ content: "unused" }]);
    const conversation = seedConversation(null);
    compressing.set(conversation.id, Date.now());
    try {
      const url = new URL(`http://localhost/api/conversations/${conversation.id}/stream`);
      const response = await handleConversationRoutes(
        new Request(url),
        url,
        `conversations/${conversation.id}/stream`,
      );
      expect(response?.status).toBe(200);
      const reader = response!.body!.getReader();
      const decoder = new TextDecoder();
      let received = "";
      // Read up to 3 chunks to find the initial engine-status snapshot frame.
      for (let i = 0; i < 3 && !received.includes("event: engine-status"); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        received += decoder.decode(value, { stream: true });
      }
      await reader.cancel();
      expect(received).toContain("event: engine-status");
      expect(received).toContain('"busy":true');
      expect(received).toContain('"phase":"compacting"');
      // Snapshot carries server-authoritative startedAt for continuous elapsed timing.
      expect(received).toContain('"startedAt":');
    } finally {
      compressing.delete(conversation.id);
    }
  });
});
