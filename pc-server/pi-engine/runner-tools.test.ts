// pi-engine/runner-tools.test.ts — Integration tests for pi runner x customTools x approval gate.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-pirunner-tools-"));

const conversations = await import("../conversations");
const { configureWorkingSet } = await import("../conversations/working-set");
const { getConversationMeta } = await import("../conversations/read-queries");
const ws = await import("../workspace");
const { workspaceRuntimeForConversation } = await import("../workspace/runtime");
const { createPiWorkspaceTools } = await import("./workspace-tools");
const { resolveToolApproval, pendingToolApprovalCount } = await import("../inference-engine/approval-gate");
const { runPiGeneration } = await import("./runner");
const { model, provider } = await import("../model-providers");
const { startFakeOpenAiSse } = await import("../test-utils/fake-openai-sse");

import type { GenerationEvent } from "../inference-engine/events";
import type { FakeOpenAiSseServer, FakeSseTurn } from "../test-utils/fake-openai-sse";

const db = conversations.openConversationsDb();
configureWorkingSet({
  loadConversation: (convId) => {
    const meta = getConversationMeta(db, convId);
    if (!meta) return undefined;
    meta.messages = conversations.loadConversationNodesFromDb(db, convId);
    return meta;
  },
  isGenerating: () => false,
  hasSseClients: () => false,
  hasDirty: () => false,
});

const fakeAssistant = { id: "a1", name: "A", systemPrompt: "", mcpServers: [] } as never;

let seq = 0;
function bindWorkspaceConversation(preset?: "confirm_each") {
  seq += 1;
  const workspace = ws.createWorkspace({ type: "managed", name: `runner-tools-${seq}` });
  if (preset) ws.updateWorkspace(workspace.id, { permissionPreset: preset });
  const conversation = {
    id: `pirunner-conv-${seq}`,
    assistantId: "a1",
    systemPrompt: null,
    title: `t-${seq}`,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    workspaceId: workspace.id,
    workspaceCwd: null,
  };
  conversations.persistConversation(conversation);
  return { workspace, conversation };
}

const servers: FakeOpenAiSseServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function scriptedRun(
  turns: FakeSseTurn[],
  conversation: { id: string },
  cwd: string,
  extras: { signal?: AbortSignal } = {},
) {
  const server = await startFakeOpenAiSse(turns);
  servers.push(server);
  const events: GenerationEvent[] = [];
  const sink = (event: GenerationEvent) => void events.push(event);
  const run = runPiGeneration({
    provider: provider({ id: crypto.randomUUID(), name: "Runner Tools Provider", baseUrl: server.baseUrl, apiKey: "sk-test" }),
    model: model("fake-model", "Runner Tools Model"),
    conversationId: conversation.id,
    cwd,
    history: [],
    promptText: "run task",
    tools: createPiWorkspaceTools({ conversation: conversation as never, assistant: fakeAssistant, sink }),
    sink,
    ...extras,
  });
  return { server, events, run };
}

function approvalStates(events: GenerationEvent[]): Array<{ type: string; reason?: string }> {
  return events
    .filter((event) => event.kind === "tool_approval_updated")
    .map((event) => (event as { approvalState: { type: string; reason?: string } }).approvalState);
}

async function waitUntil(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("pi runner x customTools integration", () => {
  test("auto-approved tool loop feeds read output back upstream and sinks final text", async () => {
    const { workspace, conversation } = bindWorkspaceConversation();
    writeFileSync(join(workspace.root, "hello.txt"), "runner-roundtrip-marker\n");
    const cwd = workspaceRuntimeForConversation(conversation as never)!.cwd;
    const { server, events, run } = await scriptedRun(
      [
        { toolCalls: [{ id: "tc-read-1", name: "read", arguments: JSON.stringify({ path: "hello.txt" }) }] },
        { content: "Read complete", usage: { prompt_tokens: 40, completion_tokens: 6 } },
      ],
      conversation,
      cwd,
    );
    const result = await run;
    expect(result.text).toBe("Read complete");
    // Second upstream request must include tool output.
    expect(server.requests.length).toBe(2);
    expect(JSON.stringify(server.requests[1])).toContain("runner-roundtrip-marker");
    // Events: auto card -> tool result -> final text; zero approval events.
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain("tool_call_created");
    expect(kinds).toContain("tool_result");
    expect(approvalStates(events)).toEqual([]);
    const toolResult = events.find((event) => event.kind === "tool_result") as
      | { output: Array<{ type?: string; text?: string }> }
      | undefined;
    expect(JSON.stringify(toolResult?.output ?? [])).toContain("runner-roundtrip-marker");
  }, 30_000);

  test("approval granted resumes loop, writes file, and finishes", async () => {
    const { workspace, conversation } = bindWorkspaceConversation("confirm_each");
    const cwd = workspaceRuntimeForConversation(conversation as never)!.cwd;
    const { events, run } = await scriptedRun(
      [
        { toolCalls: [{ id: "tc-write-1", name: "write", arguments: JSON.stringify({ path: "made.txt", content: "approved-by-gate" }) }] },
        { content: "Write complete" },
      ],
      conversation,
      cwd,
    );
    await waitUntil(() => approvalStates(events).some((state) => state.type === "pending"));
    expect(pendingToolApprovalCount()).toBe(1);
    expect(resolveToolApproval(conversation.id, "tc-write-1", { approved: true })).toBe(true);
    const result = await run;
    expect(result.text).toBe("Write complete");
    expect(readFileSync(join(workspace.root, "made.txt"), "utf-8")).toBe("approved-by-gate");
    expect(approvalStates(events).map((state) => state.type)).toEqual(["pending", "approved"]);
    expect(pendingToolApprovalCount()).toBe(0);
  }, 30_000);

  test("approval denied feeds denial error upstream without writing file", async () => {
    const { workspace, conversation } = bindWorkspaceConversation("confirm_each");
    const cwd = workspaceRuntimeForConversation(conversation as never)!.cwd;
    const { server, events, run } = await scriptedRun(
      [
        { toolCalls: [{ id: "tc-write-2", name: "write", arguments: JSON.stringify({ path: "evil.txt", content: "nope" }) }] },
        { content: "Okay, skipping write" },
      ],
      conversation,
      cwd,
    );
    await waitUntil(() => approvalStates(events).some((state) => state.type === "pending"));
    expect(resolveToolApproval(conversation.id, "tc-write-2", { approved: false, reason: "unsafe" })).toBe(true);
    const result = await run;
    expect(result.text).toBe("Okay, skipping write");
    expect(existsSync(join(workspace.root, "evil.txt"))).toBe(false);
    // Denial message reaches the model in round 2.
    expect(JSON.stringify(server.requests[1])).toContain("Tool execution denied by user");
    expect(approvalStates(events).map((state) => state.type)).toEqual(["pending", "denied"]);
    // Sink receives {error} payload matching chat engine.
    const errorResult = events.find(
      (event) => event.kind === "tool_result" && JSON.stringify((event as { output: unknown }).output).includes("denied"),
    );
    expect(errorResult).toBeDefined();
  }, 30_000);

  test("bash streaming output emits partial snapshots and final exitCode metadata", async () => {
    const { mountedWorkspaceToolNames } = await import("../workspace/runtime");
    if (!mountedWorkspaceToolNames().includes("bash")) return; // skip when bash is unavailable
    const { conversation } = bindWorkspaceConversation();
    const cwd = workspaceRuntimeForConversation(conversation as never)!.cwd;
    const { events, run } = await scriptedRun(
      [
        { toolCalls: [{ id: "tc-bash-1", name: "bash", arguments: JSON.stringify({ command: "echo first; sleep 0.5; echo second" }) }] },
        { content: "Command finished" },
      ],
      conversation,
      cwd,
    );
    const result = await run;
    expect(result.text).toBe("Command finished");
    const bashResults = events.filter(
      (event) => event.kind === "tool_result" && (event as { toolCallId: string }).toolCallId === "tc-bash-1",
    ) as Array<{ output: unknown }>;
    // Verify at least one partial snapshot arrived mid-execution with only the first half of output.
    expect(bashResults.length).toBeGreaterThanOrEqual(2);
    const partialTexts = bashResults.slice(0, -1).map((entry) => JSON.stringify(entry.output));
    expect(partialTexts.some((text) => text.includes("first") && !text.includes("second"))).toBe(true);
    const final = JSON.stringify(bashResults[bashResults.length - 1]!.output);
    expect(final).toContain("first");
    expect(final).toContain("second");
    expect(final).toContain("\"exitCode\":0");
  }, 30_000);

  test("aborting while awaiting approval returns cleanly with zero leaked waiters", async () => {
    const { workspace, conversation } = bindWorkspaceConversation("confirm_each");
    const cwd = workspaceRuntimeForConversation(conversation as never)!.cwd;
    const controller = new AbortController();
    const { events, run } = await scriptedRun(
      [{ toolCalls: [{ id: "tc-write-3", name: "write", arguments: JSON.stringify({ path: "late.txt", content: "x" }) }] }],
      conversation,
      cwd,
      { signal: controller.signal },
    );
    await waitUntil(() => approvalStates(events).some((state) => state.type === "pending"));
    controller.abort();
    // Runner contract: user abort returns cleanly without throwing.
    const result = await run;
    expect(typeof result.text).toBe("string");
    expect(existsSync(join(workspace.root, "late.txt"))).toBe(false);
    expect(approvalStates(events).map((state) => state.type)).toEqual(["pending", "denied"]);
    expect(pendingToolApprovalCount()).toBe(0);
  }, 30_000);
});
