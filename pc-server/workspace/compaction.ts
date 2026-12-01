// workspace/compaction.ts — Build compaction input and workspace activity summary for agent conversations (pure functions).

import type { JsonValue, Message, ToolPart } from "../foundation/types";
import { isRecord } from "../foundation/utils";

const READ_TOOLS = new Set(["read", "workspace_read_file"]);
const WRITE_TOOLS = new Set(["write", "workspace_write_file"]);
const EDIT_TOOLS = new Set(["edit", "workspace_edit_file"]);
const BASH_TOOLS = new Set(["bash", "workspace_shell"]);

function parseArgs(part: ToolPart): Record<string, JsonValue> {
  try {
    const parsed = JSON.parse(part.input || "{}");
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function str(value: JsonValue | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function toolFailed(part: ToolPart): boolean {
  return part.output.some((entry) => isRecord(entry) && typeof (entry as { error?: unknown }).error === "string");
}

function bashExitCode(part: ToolPart): number | null {
  for (const entry of part.output) {
    if (!isRecord(entry) || !isRecord(entry.metadata)) continue;
    const workspace = (entry.metadata as { workspace?: unknown }).workspace;
    if (!isRecord(workspace) || !isRecord(workspace.details)) continue;
    const exitCode = (workspace.details as { exitCode?: unknown }).exitCode;
    if (typeof exitCode === "number") return exitCode;
  }
  return null;
}

/** Single-line summary of a tool part for compaction input (includes failure marker). */
export function toolSummaryLine(part: ToolPart): string {
  const name = part.toolName;
  const args = parseArgs(part);
  const failed = toolFailed(part) ? " (failed)" : "";
  if (READ_TOOLS.has(name)) return `[tool] read ${str(args.path) || "?"}${failed}`;
  if (WRITE_TOOLS.has(name)) return `[tool] write ${str(args.path) || "?"}${failed}`;
  if (EDIT_TOOLS.has(name)) return `[tool] edit ${str(args.path) || "?"}${failed}`;
  if (BASH_TOOLS.has(name)) {
    const command = str(args.command) || "?";
    const exitCode = bashExitCode(part);
    const suffix = exitCode != null ? ` (exit ${exitCode})` : failed;
    return `[tool] $ ${command}${suffix}`;
  }
  return `[tool] ${name}${failed}`;
}

/** Agent variant of summaryAsText that appends tool summary lines for compaction. */
export function agentSummaryAsText(msg: Message, textSummary: string): string {
  const lines = msg.parts
    .filter((part): part is ToolPart => isRecord(part) && part.type === "tool")
    .map(toolSummaryLine);
  return lines.length === 0 ? textSummary : `${textSummary}\n${lines.join("\n")}`;
}

export interface AgentActivity {
  readFiles: string[];
  modifiedFiles: string[];
  commands: string[];
}

/** Extract deduplicated read/modified files and bash commands from compacted messages. */
export function extractAgentActivity(messages: Message[]): AgentActivity {
  const readFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  const commands = new Set<string>();
  for (const msg of messages) {
    for (const part of msg.parts) {
      if (!isRecord(part) || part.type !== "tool") continue;
      const tool = part as ToolPart;
      const args = parseArgs(tool);
      if (READ_TOOLS.has(tool.toolName)) {
        const path = str(args.path);
        if (path) readFiles.add(path);
      } else if (WRITE_TOOLS.has(tool.toolName) || EDIT_TOOLS.has(tool.toolName)) {
        // Failed writes are not counted as modified; failed reads are still kept as read.
        const path = str(args.path);
        if (path && !toolFailed(tool)) modifiedFiles.add(path);
      } else if (BASH_TOOLS.has(tool.toolName)) {
        const command = str(args.command);
        if (command) commands.add(command);
      }
    }
  }
  return { readFiles: [...readFiles], modifiedFiles: [...modifiedFiles], commands: [...commands] };
}

const MAX_LIST_ITEMS = 50;

function formatList(items: string[]): string {
  const shown = items.slice(0, MAX_LIST_ITEMS).map((item) => `  - ${item}`);
  if (items.length > MAX_LIST_ITEMS) shown.push(`  - …and ${items.length - MAX_LIST_ITEMS} more`);
  return shown.join("\n");
}

/** Format activity list for {additional_context}; returns empty string if no activity. */
export function buildAgentCompactionContext(activity: AgentActivity): string {
  const sections: string[] = [];
  if (activity.readFiles.length > 0) sections.push(`Files read:\n${formatList(activity.readFiles)}`);
  if (activity.modifiedFiles.length > 0) sections.push(`Files modified:\n${formatList(activity.modifiedFiles)}`);
  if (activity.commands.length > 0) sections.push(`Commands run:\n${formatList(activity.commands)}`);
  if (sections.length === 0) return "";
  return [
    "Workspace activity in the history being summarized. Preserve this state in the summary (files touched, commands run and their outcomes):",
    ...sections,
  ].join("\n");
}
