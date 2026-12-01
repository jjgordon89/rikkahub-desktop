// backup/workspace-android-contract.test.ts — M4-4 cross-platform contract regression (§9.1B).
// Locks the combined adapt -> wrap export pipeline (export.ts fixParts tool branch):
//   1) Adapted tools render natively: renamed to workspace_*, content/input keys match Android
//      WorkspaceToolUIs (read/write/edit/shell), and edit diff passes through to metadata;
//   2) Unadapted payloads never crash: every exported output entry carries a string type discriminator
//      so Android polymorphic ToolResult decoding never throws (e.g. failed read wrapped as text part).
import { describe, expect, test } from "bun:test";
import { adaptWorkspaceToolPartForAndroid } from "./workspace-android-export";
import { wrapToolOutputEntriesForAndroid } from "./export";

/** Exact replica of the tool branch in export.ts insertConversationsIntoDb fixParts (adapt then wrap). */
function exportToolPart(p: Record<string, unknown>): Record<string, unknown> {
  if (p.type !== "tool") return { ...p };
  const fixed = adaptWorkspaceToolPartForAndroid({ ...p });
  if (Array.isArray(fixed.output)) fixed.output = wrapToolOutputEntriesForAndroid(fixed.output);
  return fixed;
}

function toolPart(toolName: string, input: Record<string, unknown>, output: unknown[] = []) {
  return {
    type: "tool",
    toolCallId: `c-${toolName}`,
    toolName,
    input: JSON.stringify(input),
    output,
    approvalState: { type: "auto" },
  } as Record<string, unknown>;
}

/** Android content = concatenated text entries in output parsed as JSON. Parses the first text entry. */
function content(part: Record<string, unknown>): Record<string, unknown> {
  const first = (part.output as Array<{ type?: string; text?: string }>).find((e) => e.type === "text");
  return JSON.parse(first!.text!);
}

// Full agent turn: read -> edit -> write -> failed build -> passing command -> pending bash -> MCP tool.
const conversationToolParts: Record<string, unknown>[] = [
  toolPart("read", { path: "src/app.ts", offset: 1, limit: 200 }, [{ type: "text", text: "export const x = 1\n" }]),
  toolPart("edit", { path: "src/app.ts", edits: [{ oldText: "x = 1", newText: "x = 2" }] }, [
    { type: "text", text: "Applied 1 edit", metadata: { workspace: { tool: "edit", details: { diff: "@@\n-x = 1\n+x = 2" } } } },
  ]),
  toolPart("write", { path: "docs/notes.md", content: "# Notes\n" }, [{ type: "text", text: "File written (8 bytes)" }]),
  toolPart("bash", { command: "npm run build" }, [{ error: "tsc failed\n\nCommand exited with code 2" }]),
  toolPart("bash", { command: "ls -la" }, [
    { type: "text", text: "total 8\napp.ts", metadata: { workspace: { tool: "bash", details: { exitCode: 0 } } } },
  ]),
  toolPart("bash", { command: "rm -rf /tmp/build" }), // Pending approval: empty output
  toolPart("read", { path: "missing.txt" }, [{ error: "File not found: missing.txt" }]), // Failure: payload without discriminator
  { type: "tool", toolCallId: "c-mcp", toolName: "mcp__srv__fetch", input: JSON.stringify({ url: "http://x" }), output: [{ type: "text", text: "ok" }] },
  { type: "text", text: "All done." },
];

describe("cross-platform contract: adapted tools render natively", () => {
  const exported = conversationToolParts.map(exportToolPart);

  test("read → workspace_read_file,content {path,text}", () => {
    const p = exported[0]!;
    expect(p.toolName).toBe("workspace_read_file");
    expect(content(p)).toEqual({ path: "src/app.ts", text: "export const x = 1\n" });
  });

  test("edit -> workspace_edit_file, single old/new_text input, diff passed through to metadata", () => {
    const p = exported[1]!;
    expect(p.toolName).toBe("workspace_edit_file");
    expect(JSON.parse(p.input as string)).toEqual({ path: "src/app.ts", old_text: "x = 1", new_text: "x = 2" });
    const out = p.output as Array<{ type: string; text: string; metadata?: { diff?: string } }>;
    expect(out[0].metadata?.diff).toBe("@@\n-x = 1\n+x = 2"); // Android DiffMetadata, preserved by wrap (already has type)
    expect(content(p)).toEqual({ path: "src/app.ts", replacements: 1 });
  });

  test("write -> workspace_write_file, renames input.content to text", () => {
    const p = exported[2]!;
    expect(p.toolName).toBe("workspace_write_file");
    expect(JSON.parse(p.input as string)).toEqual({ path: "docs/notes.md", text: "# Notes\n" });
    expect(content(p)).toEqual({ path: "docs/notes.md" });
  });

  test("bash failure -> workspace_shell, parses exitCode from status line, full text in stderr", () => {
    const p = exported[3]!;
    expect(p.toolName).toBe("workspace_shell");
    expect(content(p)).toEqual({ exitCode: 2, stdout: "", stderr: "tsc failed\n\nCommand exited with code 2", timedOut: false });
  });

  test("bash success -> workspace_shell, content.{exitCode,stdout,stderr,timedOut}", () => {
    const p = exported[4]!;
    expect(content(p)).toEqual({ exitCode: 0, stdout: "total 8\napp.ts", stderr: "", timedOut: false });
  });

  test("pending bash only renames with empty output (Android previews from arguments)", () => {
    const p = exported[5]!;
    expect(p.toolName).toBe("workspace_shell");
    expect(p.output).toEqual([]);
  });

  test("MCP tools are untouched by workspace adapter (name and payload unchanged)", () => {
    const p = exported[7]!;
    expect(p.toolName).toBe("mcp__srv__fetch");
    expect(p.output).toEqual([{ type: "text", text: "ok" }]);
  });
});

describe("cross-platform contract: unadapted payloads never crash (polymorphic decoding)", () => {
  test("all exported tool part output entries carry a string type discriminator", () => {
    const exported = conversationToolParts.map(exportToolPart);
    for (const p of exported) {
      if (p.type !== "tool" || !Array.isArray(p.output)) continue;
      for (const entry of p.output as unknown[]) {
        expect(entry && typeof entry === "object" && !Array.isArray(entry)).toBe(true);
        expect(typeof (entry as { type?: unknown }).type).toBe("string");
      }
    }
  });

  test("failed read payload without discriminator is wrapped as text part (prevents Android decode crash)", () => {
    const p = conversationToolParts[6]!;
    const raw = adaptWorkspaceToolPartForAndroid({ ...p });
    // Adapter leaves failed read unmapped as raw {error} entry (no type)
    expect((raw.output as Array<Record<string, unknown>>)[0]!.type).toBeUndefined();
    // After the two export steps, wrapped as a text part containing the raw JSON
    const exported = exportToolPart(p);
    const entry = (exported.output as Array<{ type: string; text: string }>)[0]!;
    expect(entry.type).toBe("text");
    expect(JSON.parse(entry.text)).toEqual({ error: "File not found: missing.txt" });
  });
});
