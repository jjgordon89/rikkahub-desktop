// workspace/runtime.test.ts — Workspace runtime integration tests (M1-4)
// Covers: conditional tool mounting, execution guards (unbound/deleted/dangerous commands),
// pi core pipeline (write->read->edit via bounded Operations), and approval matrix integration.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// paths.ts captures dataDir at import time — set env var before dynamically importing modules.
process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-runtime-test-"));

const conversations = await import("../conversations");
const { configureWorkingSet } = await import("../conversations/working-set");
const { getConversationMeta } = await import("../conversations/read-queries");
const ws = await import("./index");
const runtime = await import("./runtime");
const approval = await import("../tools/approval");

const db = conversations.openConversationsDb();
// Working-set injection is module-global and may be overwritten by other test files; re-inject in beforeAll.
function installWorkingSet() {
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
}
installWorkingSet();
beforeAll(installWorkingSet);

let seq = 0;
function bindConversation(workspaceId: string | null, workspaceCwd: string | null = null) {
  seq += 1;
  const conversation = {
    id: `conv-${seq}`,
    assistantId: "a1",
    systemPrompt: null,
    title: `t-${seq}`,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
    workspaceId,
    workspaceCwd,
  };
  conversations.persistConversation(conversation);
  return conversation;
}

const fakeAssistant = { id: "a1", name: "A", systemPrompt: "", mcpServers: [] } as never;

describe("conditional mounting (openAiWorkspaceTools)", () => {
  test("does not mount for non-workspace conversation", () => {
    expect(runtime.openAiWorkspaceTools(null)).toEqual([]);
    expect(runtime.openAiWorkspaceTools(bindConversation(null))).toEqual([]);
  });

  test("managed workspace mounts pi tools", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "m1" });
    const tools = runtime.openAiWorkspaceTools(bindConversation(workspace.id));
    const names = tools.map((t) => (t.function as { name: string }).name);
    expect(names).toContain("read");
    expect(names).toContain("write");
    expect(names).toContain("edit");
    // bash depends on shell probe availability
    if (runtime.shellAvailability().available) expect(names).toContain("bash");
    const read = tools.find((t) => (t.function as { name: string }).name === "read")!.function as Record<string, unknown>;
    expect(String(read.description)).toContain("Read the contents of a file");
    expect((read.parameters as { required: string[] }).required).toEqual(["path"]);
  });

  test("folder workspace does not mount until trusted", () => {
    const root = mkdtempSync(join(tmpdir(), "rkh-folder-"));
    const workspace = ws.createWorkspace({ type: "folder", root });
    const conversation = bindConversation(workspace.id);
    expect(runtime.openAiWorkspaceTools(conversation)).toEqual([]);
    ws.trustWorkspace(workspace.id);
    expect(runtime.openAiWorkspaceTools(conversation).length).toBeGreaterThan(0);
  });
});

describe("execution guard chain (runWorkspaceTool)", () => {
  test("rejects stale call from non-workspace conversation", async () => {
    const conversation = bindConversation(null);
    await expect(
      runtime.runWorkspaceTool("read", { path: "a.txt" }, { conversationId: conversation.id }),
    ).rejects.toThrow(/not bound to a workspace/);
  });

  test("rejects call when workspace is deleted", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "gone" });
    const conversation = bindConversation(workspace.id);
    // Delete DB row directly to simulate dangling reference
    db.exec(`DELETE FROM pc_workspace WHERE id = '${workspace.id}'`);
    await expect(
      runtime.runWorkspaceTool("read", { path: "a.txt" }, { conversationId: conversation.id }),
    ).rejects.toThrow(/no longer exists/);
  });

  test("blocks unapproved dangerous command; userApproved allows through to shell", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "danger" });
    const conversation = bindConversation(workspace.id);
    await expect(
      runtime.runWorkspaceTool("bash", { command: "rm -rf /" }, { conversationId: conversation.id }),
    ).rejects.toThrow(/blocked by safety policy/);
    if (runtime.shellAvailability().available) {
      // Harmless variant matching the denylist to verify approval gate without running rm
      const result = await runtime.runWorkspaceTool(
        "bash",
        { command: "echo would-run; true # rm -rf /" },
        { conversationId: conversation.id, userApproved: true },
      );
      const text = result.output.map((o) => ("text" in o ? o.text : "")).join("");
      expect(text).toContain("would-run");
    }
  });

  test("full_access does not block dangerous commands", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "danger-full" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "full_access" });
    const conversation = bindConversation(workspace.id);
    if (!runtime.shellAvailability().available) return;
    // Harmless variant matching denylist: reaches shell under full_access without userApproved
    const result = await runtime.runWorkspaceTool(
      "bash",
      { command: "echo full-run; true # rm -rf /" },
      { conversationId: conversation.id },
    );
    const text = result.output.map((o) => ("text" in o ? o.text : "")).join("");
    expect(text).toContain("full-run");
  });
});

describe("wide vs strict boundary selection", () => {
  const joined = (result: { output: Array<Record<string, unknown>> }) =>
    result.output.map((o) => (typeof o.text === "string" ? o.text : "")).join("");

  test("balanced: unapproved out-of-workspace write rejected; userApproved succeeds via wide boundary", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "wide-approved" });
    const conversation = bindConversation(workspace.id);
    const outsideDir = mkdtempSync(join(tmpdir(), "rkh-wide-out-"));
    const target = join(outsideDir, "note.txt");
    await expect(
      runtime.runWorkspaceTool("write", { path: target, content: "hi" }, { conversationId: conversation.id }),
    ).rejects.toThrow(/outside the workspace boundary/);
    await runtime.runWorkspaceTool("write", { path: target, content: "hi" }, { conversationId: conversation.id, userApproved: true });
    expect(readFileSync(target, "utf8")).toBe("hi");
    // edit shares wide boundary when approved
    await runtime.runWorkspaceTool(
      "edit",
      { path: target, edits: [{ oldText: "hi", newText: "hello" }] },
      { conversationId: conversation.id, userApproved: true },
    );
    expect(readFileSync(target, "utf8")).toBe("hello");
  });

  test("full_access: out-of-workspace write auto-approved; in-workspace write unaffected", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "wide-full" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "full_access" });
    const conversation = bindConversation(workspace.id);
    const outsideDir = mkdtempSync(join(tmpdir(), "rkh-full-out-"));
    await runtime.runWorkspaceTool("write", { path: join(outsideDir, "w.txt"), content: "w" }, { conversationId: conversation.id });
    expect(readFileSync(join(outsideDir, "w.txt"), "utf8")).toBe("w");
    // Regression: managed root under dataDir/workspaces/ remains writable
    const inZone = await runtime.runWorkspaceTool("write", { path: "in-zone.txt", content: "in" }, { conversationId: conversation.id });
    expect(joined(inZone)).toContain("Successfully wrote");
    expect(readFileSync(join(workspace.root, "in-zone.txt"), "utf8")).toBe("in");
  });

  test("wide boundary has no blacklist: full_access allows system/dataDir paths", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "wide-allow" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "full_access" });
    const conversation = bindConversation(workspace.id);
    // System dir: use safe temp-redirected path to verify no hard block without writing to OS dirs
    const sysTarget = process.platform === "win32"
      ? join(process.env.SystemRoot ?? String.raw`C:\Windows`, "Temp", "rkh-allow-test.txt")
      : "/tmp/rkh-allow-test.txt";
    await runtime.runWorkspaceTool("write", { path: sysTarget, content: "x" }, { conversationId: conversation.id });
    expect(readFileSync(sysTarget, "utf8")).toBe("x");
    // pc-data: no longer hard-blocked; write inside test workspace root
    const { dataDir } = await import("../foundation/paths");
    const dataTarget = join(workspace.root, "appdata-ok.txt");
    expect(dataTarget.startsWith(join(dataDir, "workspaces"))).toBe(true); // Confirm path is inside pc-data
    await runtime.runWorkspaceTool("write", { path: dataTarget, content: "x" }, { conversationId: conversation.id });
    expect(readFileSync(dataTarget, "utf8")).toBe("x");
  });
});

describe("pi core pipeline (bounded Operations)", () => {
  const workspace = ws.createWorkspace({ type: "managed", name: "e2e" });
  const conversation = bindConversation(workspace.id);
  const ctx = { conversationId: conversation.id };

  test("write -> read -> edit round-trip with metadata.workspace details", async () => {
    const written = await runtime.runWorkspaceTool("write", { path: "src/app.ts", content: "const a = 1;\n" }, ctx);
    expect(written.output.map((o) => ("text" in o ? o.text : "")).join("")).toContain("Successfully wrote");

    const read = await runtime.runWorkspaceTool("read", { path: "src/app.ts" }, ctx);
    expect(read.output.map((o) => ("text" in o ? o.text : "")).join("")).toContain("const a = 1;");

    const edited = await runtime.runWorkspaceTool(
      "edit",
      { path: "src/app.ts", edits: [{ oldText: "const a = 1;", newText: "const a = 2;" }] },
      ctx,
    );
    const first = edited.output[0] as { metadata?: { workspace?: { tool: string; details: { diff?: string } } } };
    expect(first.metadata?.workspace?.tool).toBe("edit");
    expect(String(first.metadata?.workspace?.details.diff ?? "")).toContain("const a = 2;");
  });

  test("write outside boundary rejected; read outside boundary allowed", async () => {
    await expect(
      runtime.runWorkspaceTool("write", { path: "../escape.txt", content: "x" }, ctx),
    ).rejects.toThrow(/outside the workspace/);
    const outsideDir = mkdtempSync(join(tmpdir(), "rkh-read-out-"));
    writeFileSync(join(outsideDir, "free.txt"), "free-read");
    const read = await runtime.runWorkspaceTool("read", { path: join(outsideDir, "free.txt") }, ctx);
    expect(read.output.map((o) => ("text" in o ? o.text : "")).join("")).toContain("free-read");
  });

  test("workspaceCwd resolves relative paths", async () => {
    await runtime.runWorkspaceTool("write", { path: "sub/inner.txt", content: "inner\n" }, ctx);
    const scoped = bindConversation(workspace.id, join(workspace.root, "sub"));
    const read = await runtime.runWorkspaceTool("read", { path: "inner.txt" }, { conversationId: scoped.id });
    expect(read.output.map((o) => ("text" in o ? o.text : "")).join("")).toContain("inner");
  });
});

describe("approval matrix integration via tools/approval", () => {
  test("balanced: auto-approves in-workspace write & normal bash; requires approval for dangerous/out-of-bounds", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "appr" });
    ws.updateWorkspace(workspace.id, { permissionPreset: "balanced" });
    const conversation = bindConversation(workspace.id);
    // Before args arrive (lower bound): balanced is all auto
    expect(approval.toolNeedsApproval("write", fakeAssistant, conversation)).toBe(false);
    expect(approval.toolNeedsApproval("bash", fakeAssistant, conversation)).toBe(false);
    expect(approval.toolNeedsApproval("read", fakeAssistant, conversation)).toBe(false);
    // With full args (final): in-workspace write auto; dangerous/out-of-bounds pending with reason
    expect(approval.toolNeedsApproval("write", fakeAssistant, conversation, JSON.stringify({ path: "a.txt" }))).toBe(false);
    expect(approval.toolNeedsApproval("bash", fakeAssistant, conversation, JSON.stringify({ command: "ls -la" }))).toBe(false);
    const dangerous = approval.initialApprovalState("bash", fakeAssistant, conversation, JSON.stringify({ command: "rm -rf /" }));
    expect(dangerous.type).toBe("pending");
    expect((dangerous as { reason?: string }).reason).toContain("Destructive command pattern");
    const outside = approval.initialApprovalState("write", fakeAssistant, conversation, JSON.stringify({ path: "../outside.txt" }));
    expect(outside.type).toBe("pending");
    expect((outside as { reason?: string }).reason).toContain("Writes outside the workspace");

    ws.updateWorkspace(workspace.id, { permissionPreset: "confirm_each" });
    expect(approval.toolNeedsApproval("write", fakeAssistant, conversation)).toBe(true);
    expect(approval.initialApprovalState("edit", fakeAssistant, conversation)).toEqual({ type: "pending" });
    // confirm_each always requires approval without extra reason
    expect(approval.initialApprovalState("bash", fakeAssistant, conversation, JSON.stringify({ command: "ls" }))).toEqual({ type: "pending" });

    ws.updateWorkspace(workspace.id, { permissionPreset: "full_access" });
    expect(approval.toolNeedsApproval("bash", fakeAssistant, conversation)).toBe(false);
    // full_access: auto-approves dangerous commands and out-of-workspace writes
    expect(approval.toolNeedsApproval("bash", fakeAssistant, conversation, JSON.stringify({ command: "rm -rf /" }))).toBe(false);
    expect(approval.toolNeedsApproval("write", fakeAssistant, conversation, JSON.stringify({ path: "../outside.txt" }))).toBe(false);
  });

  test("non-workspace conversation does not attach approval for same-named tools", () => {
    expect(approval.toolNeedsApproval("bash", fakeAssistant, bindConversation(null))).toBe(false);
    expect(approval.toolNeedsApproval("bash", fakeAssistant, undefined)).toBe(false);
  });
});

describe("shell runner hardening (M1-5)", () => {
  test("timeout clamping: default/excess -> 30min cap; valid values pass through", () => {
    expect(runtime.clampBashTimeoutSeconds(undefined)).toBe(runtime.BASH_HARD_TIMEOUT_SECONDS);
    expect(runtime.clampBashTimeoutSeconds(999_999)).toBe(runtime.BASH_HARD_TIMEOUT_SECONDS);
    expect(runtime.clampBashTimeoutSeconds(60)).toBe(60);
    expect(runtime.clampBashTimeoutSeconds(-5)).toBe(runtime.BASH_HARD_TIMEOUT_SECONDS);
    expect(runtime.clampBashTimeoutSeconds(Number.NaN)).toBe(runtime.BASH_HARD_TIMEOUT_SECONDS);
  });

  const shellOk = runtime.shellAvailability().available;

  test.if(shellOk)("streams partial output via onToolPartialOutput", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "stream" });
    const conversation = bindConversation(workspace.id);
    const partials: string[] = [];
    const result = await runtime.runWorkspaceTool(
      "bash",
      { command: "echo first; sleep 0.3; echo second" },
      {
        conversationId: conversation.id,
        onToolPartialOutput: (output) => partials.push(output.map((o) => ("text" in o ? o.text : "")).join("")),
      },
    );
    const finalText = result.output.map((o) => ("text" in o ? o.text : "")).join("");
    expect(finalText).toContain("first");
    expect(finalText).toContain("second");
    // Under 100ms throttle, at least one intermediate frame should contain only first
    expect(partials.some((text) => text.includes("first") && !text.includes("second"))).toBe(true);
  }, 15_000);

  test.if(shellOk)("abort kills process tree and reports Command aborted", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "abort" });
    const conversation = bindConversation(workspace.id);
    const controller = new AbortController();
    const started = Date.now();
    const pending = runtime.runWorkspaceTool(
      "bash",
      { command: "sleep 30" },
      { conversationId: conversation.id, signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 300);
    await expect(pending).rejects.toThrow(/Command aborted/);
    expect(Date.now() - started).toBeLessThan(10_000); // Finished well before 30s -> process tree killed
  }, 15_000);

  test.if(shellOk)("timeout terminates command and reports timed out", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "timeout" });
    const conversation = bindConversation(workspace.id);
    await expect(
      runtime.runWorkspaceTool("bash", { command: "sleep 30", timeout: 1 }, { conversationId: conversation.id }),
    ).rejects.toThrow(/timed out after 1 seconds/);
  }, 15_000);
});
