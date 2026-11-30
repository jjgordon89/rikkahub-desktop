// lib/workspace-tool-model.ts — Pure data model for workspace tool parts (no React/UI dependencies).
// Shared by message-grouping.ts and workspace-tool-part.tsx; supports both native pi names and Android workspace_* aliases.

import type { ToolPart } from "~/types";

export type WorkspaceToolKind = "read" | "write" | "edit" | "bash";

const KIND_BY_TOOL_NAME: Record<string, WorkspaceToolKind> = {
  // native pi names (PC)
  read: "read",
  write: "write",
  edit: "edit",
  bash: "bash",
  // Android aliases (from backup import)
  workspace_read_file: "read",
  workspace_write_file: "write",
  workspace_edit_file: "edit",
  workspace_shell: "bash",
};

export function workspaceToolKind(toolName: string): WorkspaceToolKind | null {
  return KIND_BY_TOOL_NAME[toolName] ?? null;
}

/** write/edit/bash mutate state; read is read-only reconnaissance and stays in ChainOfThought. */
export function isWorkspaceActionTool(toolName: string): boolean {
  const kind = workspaceToolKind(toolName);
  return kind !== null && kind !== "read";
}

// ===== Part data extraction (defensive for Android-imported arg keys) =====

export function parseArgs(input: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(input || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function strField(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

export function numField(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Structured details live on the first text output item's metadata.workspace.details. */
export function workspaceDetails(tool: ToolPart): Record<string, unknown> | null {
  for (const entry of tool.output) {
    if (!entry || typeof entry !== "object") continue;
    const meta = (entry as { metadata?: unknown }).metadata;
    if (!meta || typeof meta !== "object") continue;
    const workspace = (meta as Record<string, unknown>).workspace;
    if (!workspace || typeof workspace !== "object") continue;
    const details = (workspace as Record<string, unknown>).details;
    if (details && typeof details === "object") return details as Record<string, unknown>;
  }
  return null;
}

export function outputText(tool: ToolPart): string {
  return tool.output
    .filter((entry): entry is { type: "text"; text: string } =>
      Boolean(entry && typeof entry === "object" && (entry as { type?: unknown }).type === "text"),
    )
    .map((entry) => entry.text)
    .join("\n");
}

export function outputError(tool: ToolPart): string | null {
  for (const entry of tool.output) {
    if (entry && typeof entry === "object" && typeof (entry as { error?: unknown }).error === "string") {
      return (entry as { error: string }).error;
    }
  }
  return null;
}

/** Structured bash exit code (details.exitCode); null if pending or non-bash. */
export function workspaceExitCode(tool: ToolPart): number | null {
  const details = workspaceDetails(tool);
  const value = details?.exitCode;
  return typeof value === "number" ? value : null;
}

/** Single source of truth for terminal action failure: rejected, error payload, or non-zero bash exit.
 *  Avoids touching outputText so per-delta grouping stays O(output items) with zero parsing. */
function terminalFailure(tool: ToolPart, kind: WorkspaceToolKind): boolean {
  if (tool.approvalState.type === "denied") return true;
  if (tool.output.length === 0) return false;
  if (outputError(tool) !== null) return true;
  if (kind === "bash") {
    const exitCode = workspaceExitCode(tool);
    return exitCode !== null && exitCode !== 0;
  }
  return false;
}

/** Extract failed workspace actions (write/edit/bash) out of ChainOfThought into standalone cards;
 *  routine successes stay collapsed, and read is never extracted. */
export function isFailedWorkspaceAction(tool: ToolPart): boolean {
  const kind = workspaceToolKind(tool.toolName);
  if (kind === null || kind === "read") return false;
  return terminalFailure(tool, kind);
}

// ===== Shared view model for action cards and steps =====

export interface WorkspaceActionModel {
  kind: WorkspaceToolKind;
  args: Record<string, unknown>;
  details: Record<string, unknown> | null;
  text: string;
  error: string | null;
  denied: boolean;
  deniedReason: string;
  /** Whether a terminal result has arrived (exitCode for bash; any output otherwise). */
  finished: boolean;
  exitCode: number | null;
  /** Terminal failure (rejected/error/non-zero exit); matches isFailedWorkspaceAction. */
  failed: boolean;
}

export function buildWorkspaceActionModel(tool: ToolPart): WorkspaceActionModel {
  const kind = workspaceToolKind(tool.toolName) ?? "bash";
  const args = parseArgs(tool.input);
  const details = workspaceDetails(tool);
  const error = outputError(tool);
  const denied = tool.approvalState.type === "denied";
  const deniedReason = tool.approvalState.type === "denied" ? (tool.approvalState.reason ?? "") : "";
  const exitCode = details && typeof details.exitCode === "number" ? details.exitCode : null;
  const finished =
    denied || error !== null || (kind === "bash" ? details !== null && "exitCode" in details : tool.output.length > 0);
  return {
    kind,
    args,
    details,
    text: outputText(tool),
    error,
    denied,
    deniedReason,
    finished,
    exitCode,
    failed: terminalFailure(tool, kind),
  };
}
