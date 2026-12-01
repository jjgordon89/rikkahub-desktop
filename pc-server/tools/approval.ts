// tools/approval.ts — Pure tool approval state evaluation.
// Workspace tools (read/write/edit/bash) use the workspace permissionPreset matrix (workspace/approval.ts).
// Two-stage monotonic evaluation: lower bound when args are omitted, final decision once args arrive.

import { getStringArray, isRecord } from "../foundation/utils";
import type { Assistant, Conversation, JsonValue, ToolApprovalState } from "../foundation/types";
import { skillsDir } from "../foundation/paths";
import { state } from "../persistence/json-store";
import {
  isWorkspaceToolName,
  lexicalWorkspaceCwd,
  workspaceCallApprovalReason,
  workspaceToolNeedsApproval,
  type WorkspaceToolName,
} from "../workspace/approval";
import { getWorkspace } from "../workspace";

type ConversationWorkspacePick = Pick<Conversation, "workspaceId" | "workspaceCwd">;

function parseArgsRecord(args: string): Record<string, JsonValue> {
  try {
    const parsed = JSON.parse(args) as JsonValue;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Workspace tool approval check (lower bound when args are omitted during streaming). */
function workspaceApprovalDecision(
  toolName: WorkspaceToolName,
  conversation: ConversationWorkspacePick | null | undefined,
  args?: string,
): { pending: boolean; reason?: string } {
  // Workspace tools only mount on workspace conversations; non-workspace calls are rejected at execution.
  const workspaceId = conversation?.workspaceId;
  if (!workspaceId) return { pending: false };
  const workspace = getWorkspace(workspaceId);
  // Missing workspace record -> fall back to strictest profile.
  const preset = workspace?.permissionPreset ?? "confirm_each";
  if (args === undefined || !workspace) {
    return { pending: workspaceToolNeedsApproval(toolName, preset) };
  }
  const reason = workspaceCallApprovalReason(toolName, preset, parseArgsRecord(args), {
    root: workspace.root,
    cwd: lexicalWorkspaceCwd(workspace.root, conversation?.workspaceCwd),
    // §6.7: pc-data/skills/ is writable without approval.
    approvalExemptWritePrefixes: [skillsDir],
  });
  if (reason === null) return { pending: false };
  return { pending: true, ...(reason ? { reason } : {}) };
}

export function getMcpToolOverride(
  assistant: Assistant,
  serverId: string,
  toolName: string,
): { enable?: boolean; needsApproval?: boolean } | undefined {
  const overrides = isRecord(assistant.mcpToolOverrides)
    ? (assistant.mcpToolOverrides as Record<string, Record<string, { enable?: boolean; needsApproval?: boolean }>>)
    : undefined;
  if (!overrides) return undefined;
  const perServer = overrides[serverId];
  if (!perServer) return undefined;
  return perServer[toolName];
}

// Per-assistant resolved enable state for a tool. Global tool.enable=false ⇒ false (override
// can never reactivate a globally-disabled tool — matches the rule that globally disabled
// tools are hidden in conversations. Otherwise, the override.enable wins; absence falls back to true.
export function isMcpToolEnabledForAssistant(
  assistant: Assistant,
  serverId: string,
  tool: Record<string, unknown>,
): boolean {
  if (tool.enable === false) return false;
  const override = getMcpToolOverride(assistant, serverId, String(tool.name ?? ""));
  if (override?.enable === false) return false;
  return true;
}

// Per-assistant resolved needsApproval state. Override wins when set (true/false), otherwise
// falls back to the global per-tool needsApproval flag.
export function isMcpToolApprovalRequiredForAssistant(
  assistant: Assistant,
  serverId: string,
  tool: Record<string, unknown>,
): boolean {
  const override = getMcpToolOverride(assistant, serverId, String(tool.name ?? ""));
  if (typeof override?.needsApproval === "boolean") return override.needsApproval;
  return tool.needsApproval === true;
}

// Returns true if this tool requires user approval before executing — mirrors Android's
// GenerationHandler.kt:184-189 logic (`toolDef?.needsApproval == true && state is Auto -> Pending`).
// PC scope: `ask_user` is always pending (it's literally a "ask the user" prompt), and any
// MCP tool whose effective needsApproval (override-resolved) is true gets pending too. Local
// built-ins (search/scrape/memory/etc.) currently never need approval — Android matches.
export function toolNeedsApproval(
  toolName: string,
  assistant: Assistant,
  conversation?: ConversationWorkspacePick | null,
  args?: string,
): boolean {
  if (!toolName) return false;
  if (toolName === "ask_user") return true;
  if (isWorkspaceToolName(toolName)) {
    return workspaceApprovalDecision(toolName, conversation, args).pending;
  }
  if (!toolName.startsWith("mcp__")) return false;
  const selected = new Set(getStringArray(assistant.mcpServers));
  const servers = (state.settings.mcpServers as Array<Record<string, unknown>>)
    .filter((server) => selected.has(String(server.id ?? "")) && isRecord(server.commonOptions) && server.commonOptions.enable !== false);
  for (const server of servers) {
    const common = server.commonOptions as Record<string, unknown>;
    const tools = Array.isArray(common.tools) ? common.tools.filter(isRecord) : [];
    const matched = tools.find(
      (tool) =>
        isMcpToolEnabledForAssistant(assistant, String(server.id ?? ""), tool)
        && `mcp__${String(tool.name ?? "").replace(/[^a-zA-Z0-9_-]/g, "_")}` === toolName,
    );
    if (matched) return isMcpToolApprovalRequiredForAssistant(assistant, String(server.id ?? ""), matched);
  }
  return false;
}

export function initialApprovalState(
  toolName: string,
  assistant: Assistant,
  conversation?: ConversationWorkspacePick | null,
  args?: string,
): ToolApprovalState {
  if (isWorkspaceToolName(toolName)) {
    const decision = workspaceApprovalDecision(toolName, conversation, args);
    if (!decision.pending) return { type: "auto" };
    return decision.reason ? { type: "pending", reason: decision.reason } : { type: "pending" };
  }
  return toolNeedsApproval(toolName, assistant, conversation) ? { type: "pending" } : { type: "auto" };
}
