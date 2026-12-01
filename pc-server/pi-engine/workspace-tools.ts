// pi-engine/workspace-tools.ts — Registers our seven workspace tools as pi customTools (P3).
//
// Wraps workspace/ executeWorkspaceToolCore (guards, dangerous command blocking, boundaries, K3 shell)
// into pi ToolDefinitions while disabling pi built-in tools (noTools: "builtin").
// Approval is internalized via approval-flow.gateToolApproval, and executionMode is "sequential"
// so approval cards and bash output stay ordered.

import type { ToolDefinition } from "../../pi/packages/coding-agent/src/core/extensions/types.ts";
import type { Assistant, Conversation, JsonValue } from "../foundation/types";
import type { GenerationEventSink } from "../inference-engine/events";
import { initialApprovalState } from "../tools/approval";
import type { WorkspaceToolName } from "../workspace/approval";
import { executeWorkspaceToolCore, jsonSafeDetails, openAiWorkspaceTools } from "../workspace/runtime";
import type { WorkspaceToolOutput } from "../workspace/tools/types";
import { prepareEditArguments } from "../workspace/tools/edit";
import { gateToolApproval } from "../inference-engine/approval-flow";

type PiToolParameters = ToolDefinition["parameters"];
type PiToolResult = Awaited<ReturnType<ToolDefinition["execute"]>>;

/** One-line Available tools summaries mirrored verbatim from pi built-in tools. */
const PROMPT_SNIPPETS: Record<WorkspaceToolName, string> = {
  read: "Read file contents", // tools/read.ts:213
  bash: "Execute bash commands (ls, grep, find, etc.)", // tools/bash.ts:328
  edit: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call", // tools/edit.ts:297
  write: "Create or overwrite files", // tools/write.ts:191
  grep: "Search file contents for patterns (respects .gitignore)", // tools/grep.ts:132
  find: "Find files by glob pattern (respects .gitignore)", // tools/find.ts:118
  ls: "List directory contents", // tools/ls.ts:104
};

/** Guidelines entries mirrored from pi built-in tools (omitting PI_* env vars for bash). */
const PROMPT_GUIDELINES: Partial<Record<WorkspaceToolName, string[]>> = {
  read: ["Use read to examine files instead of cat or sed."], // tools/read.ts:214
  write: ["Use write only for new files or complete rewrites."], // tools/write.ts:192
  edit: [
    "Use edit for precise changes (edits[].oldText must match exactly)",
    "When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
    "Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
    "Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
  ], // tools/edit.ts:299-304
};

export interface PiWorkspaceToolsContext {
  /** Conversation instance (provides workspaceId/workspaceCwd context and ownership guard). */
  conversation: Conversation;
  /** Assistant snapshot (for initialApprovalState signature). */
  assistant: Assistant;
  /** Sink for approval state transition events (pending/approved/denied). */
  sink: GenerationEventSink;
}

/** Map core tool output to pi AgentToolResult with {workspace:{tool,details}} metadata for event-bridge. */
function toPiToolResult(name: WorkspaceToolName, output: WorkspaceToolOutput<unknown>): PiToolResult {
  const details = jsonSafeDetails(output.details);
  return {
    content: output.content,
    details: details ? { workspace: { tool: name, details } } : {},
  } as PiToolResult;
}

function buildTool(
  name: WorkspaceToolName,
  declaration: { description: string; parameters: Record<string, unknown> },
  ctx: PiWorkspaceToolsContext,
): ToolDefinition {
  return {
    name,
    // Match pi built-in tool label (lowercase tool name).
    label: name,
    description: declaration.description,
    promptSnippet: PROMPT_SNIPPETS[name],
    ...(PROMPT_GUIDELINES[name] ? { promptGuidelines: PROMPT_GUIDELINES[name] } : {}),
    parameters: declaration.parameters as unknown as PiToolParameters,
    ...(name === "edit" ? { prepareArguments: prepareEditArguments as ToolDefinition["prepareArguments"] } : {}),
    executionMode: "sequential",
    async execute(toolCallId, params, signal, onUpdate) {
      const args = (params ?? {}) as Record<string, JsonValue>;
      // Internalized approval gate via shared state machine; returns true only on explicit user approval.
      const approval = initialApprovalState(name, ctx.assistant, ctx.conversation, JSON.stringify(args));
      // Domain 4-1: truncated summary of the approval target for notifications.
      const approvalTarget = args.command ?? args.path;
      const approvalSummary = typeof approvalTarget === "string" && approvalTarget.trim() ? approvalTarget.trim().slice(0, 120) : undefined;
      const userApproved = await gateToolApproval(approval, {
        conversationId: ctx.conversation.id,
        toolCallId,
        sink: ctx.sink,
        signal,
        toolName: name,
        ...(approvalSummary ? { summary: approvalSummary } : {}),
      });
      const result = await executeWorkspaceToolCore(name, args, {
        conversationId: ctx.conversation.id,
        userApproved,
        signal,
        // Stream partial output via pi native onUpdate channel.
        onUpdate: onUpdate ? (partial) => onUpdate(toPiToolResult(name, partial)) : undefined,
      });
      return toPiToolResult(name, result);
    },
  };
}

/** Assemble pi customTools per K3 mount matrix (reusing openAiWorkspaceTools declarations). */
export function createPiWorkspaceTools(ctx: PiWorkspaceToolsContext): ToolDefinition[] {
  const declarations = openAiWorkspaceTools(ctx.conversation);
  return declarations.map((decl) => {
    const fn = decl.function as Record<string, JsonValue>;
    const name = String(fn.name) as WorkspaceToolName;
    return buildTool(
      name,
      { description: String(fn.description), parameters: fn.parameters as Record<string, unknown> },
      ctx,
    );
  });
}
