// workspace/agents-file.test.ts — P4 AGENTS.md editing entry point (spec §3.3)
//
// Domain invariants: read/write the exact candidate file pi loads (same order as loadContextFileFromDir),
// provide starter template for new AGENTS.md when absent, reject oversized writes, and verify GET/PUT API.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-agentsfile-test-"));

const conversations = await import("../conversations");
conversations.openConversationsDb();
const ws = await import("../workspace");
const { DEFAULT_AGENTS_TEMPLATE, readWorkspaceAgentsFile, writeWorkspaceAgentsFile } = await import("./files");
const { handleWorkspaceRoutes } = await import("../api/handlers/workspaces");

afterAll(() => {
  // Dedicated mkdtemp data dir; no cleanup needed.
});

describe("AGENTS.md domain operations", () => {
  test("missing file: exists=false with default template; writing creates standard AGENTS.md", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "agents-blank" });
    const initial = readWorkspaceAgentsFile(workspace);
    expect(initial).toMatchObject({ fileName: "AGENTS.md", exists: false, content: "" });
    expect(initial.template).toBe(DEFAULT_AGENTS_TEMPLATE);

    const written = writeWorkspaceAgentsFile(workspace, "# My Project Guidelines\n");
    expect(written.fileName).toBe("AGENTS.md");
    expect(readFileSync(join(workspace.root, "AGENTS.md"), "utf-8")).toBe("# My Project Guidelines\n");
    expect(readWorkspaceAgentsFile(workspace)).toMatchObject({ exists: true, content: "# My Project Guidelines\n" });
  });

  test("existing CLAUDE.md: reads/writes in place following pi candidate order without shadowing", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "agents-claude" });
    writeFileSync(join(workspace.root, "CLAUDE.md"), "claude instructions", "utf-8");
    expect(readWorkspaceAgentsFile(workspace)).toMatchObject({ fileName: "CLAUDE.md", exists: true, content: "claude instructions" });

    writeWorkspaceAgentsFile(workspace, "updated");
    expect(readFileSync(join(workspace.root, "CLAUDE.md"), "utf-8")).toBe("updated");
  });

  test("rejects writes exceeding 512KB", () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "agents-limit" });
    expect(() => writeWorkspaceAgentsFile(workspace, "x".repeat(512 * 1024 + 1))).toThrow("too large");
  });
});

describe("AGENTS.md API", () => {
  test("GET/PUT end-to-end; returns 404 for missing workspace", async () => {
    const workspace = ws.createWorkspace({ type: "managed", name: "agents-api" });
    const base = `workspaces/${workspace.id}/agents-file`;
    const url = new URL(`http://localhost/api/${base}`);

    const got = await handleWorkspaceRoutes(new Request(url), url, base);
    expect(got?.status).toBe(200);
    const gotBody = (await got?.json()) as { agentsFile: { exists: boolean; template: string } };
    expect(gotBody.agentsFile.exists).toBe(false);
    expect(gotBody.agentsFile.template).toContain("# AGENTS.md");

    const put = await handleWorkspaceRoutes(
      new Request(url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "api written" }),
      }),
      url,
      base,
    );
    expect(put?.status).toBe(200);
    expect(readFileSync(join(workspace.root, "AGENTS.md"), "utf-8")).toBe("api written");

    const missing = new URL("http://localhost/api/workspaces/nope/agents-file");
    const notFound = await handleWorkspaceRoutes(new Request(missing), missing, "workspaces/nope/agents-file");
    expect(notFound?.status).toBe(404);
  });
});
