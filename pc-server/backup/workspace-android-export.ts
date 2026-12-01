// backup/workspace-android-export.ts — PC->Android export adapter for workspace tool history.
// Maps pi tool parts (read/write/edit/bash) to Android workspace_* tool contracts
// (WorkspaceToolUIs.kt) at export time without mutating PC internal data.
// Unmappable shapes (e.g. error payloads) pass through to wrapToolOutputEntriesForAndroid.

import { isRecord } from "../foundation/utils";

const PI_TO_ANDROID_TOOL_NAME: Record<string, string> = {
  read: "workspace_read_file",
  write: "workspace_write_file",
  edit: "workspace_edit_file",
  bash: "workspace_shell",
};

function parseInput(value: unknown): Record<string, unknown> {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Concatenate text entries from tool output (matching Android ChatMessageTools). */
function joinedText(output: unknown[]): string {
  return output
    .filter((entry): entry is { type: "text"; text: string } =>
      isRecord(entry) && entry.type === "text" && typeof entry.text === "string")
    .map((entry) => entry.text)
    .join("\n");
}

function firstErrorText(output: unknown[]): string | null {
  for (const entry of output) {
    if (isRecord(entry) && typeof entry.error === "string") return entry.error;
  }
  return null;
}

/** Extract metadata.workspace.details attached by runtime.ts on the first text entry. */
function workspaceDetails(output: unknown[]): Record<string, unknown> | null {
  for (const entry of output) {
    if (!isRecord(entry) || !isRecord(entry.metadata)) continue;
    const workspace = (entry.metadata as { workspace?: unknown }).workspace;
    if (isRecord(workspace) && isRecord(workspace.details)) return workspace.details as Record<string, unknown>;
  }
  return null;
}

function textEntry(json: Record<string, unknown>, metadata?: Record<string, unknown>): Record<string, unknown> {
  return { type: "text", text: JSON.stringify(json), ...(metadata ? { metadata } : {}) };
}

/** Parse exit code / timeout from pi bash error text for Android native shell badges. */
function parseBashFailure(message: string): { exitCode?: number; timedOut: boolean } {
  const exitMatch = message.match(/Command exited with code (\d+)\s*$/);
  return {
    ...(exitMatch ? { exitCode: Number(exitMatch[1]) } : {}),
    timedOut: /Command timed out after \d+(?:\.\d+)? seconds\s*$/.test(message),
  };
}

/** Map a workspace tool part to Android workspace_* shape (pure function; non-workspace parts pass through). */
export function adaptWorkspaceToolPartForAndroid(part: Record<string, unknown>): Record<string, unknown> {
  const piName = String(part.toolName ?? "");
  const androidName = PI_TO_ANDROID_TOOL_NAME[piName];
  if (!androidName || part.type !== "tool") return part;

  const args = parseInput(part.input);
  const output = Array.isArray(part.output) ? part.output : [];
  const adapted: Record<string, unknown> = { ...part, toolName: androidName };
  const error = firstErrorText(output);
  const executed = output.length > 0;

  if (piName === "read") {
    // Android ReadFileToolUI expects content.text; leave error payloads unmapped for fallback.
    if (executed && error === null) {
      adapted.output = [textEntry({ path: String(args.path ?? ""), text: joinedText(output) })];
    }
    return adapted;
  }

  if (piName === "write") {
    // Android WriteFileToolUI reads arguments.text; rename pi content key.
    const { content, ...rest } = args;
    adapted.input = JSON.stringify({ ...rest, text: String(content ?? "") });
    if (executed && error === null) {
      adapted.output = [textEntry({ path: String(args.path ?? "") })];
    }
    return adapted;
  }

  if (piName === "edit") {
    // Unexecuted preview only supports single old_text/new_text; leave multi-edit for DefaultToolPreview.
    const edits = Array.isArray(args.edits) ? args.edits.filter(isRecord) : [];
    const single = edits.length === 1 ? edits[0] : null;
    adapted.input = JSON.stringify({
      path: String(args.path ?? ""),
      ...(single && typeof single.oldText === "string" && typeof single.newText === "string"
        ? { old_text: single.oldText, new_text: single.newText }
        : {}),
    });
    const diff = workspaceDetails(output)?.diff;
    if (executed && error === null) {
      adapted.output = [textEntry(
        { path: String(args.path ?? ""), replacements: edits.length },
        typeof diff === "string" && diff ? { diff } : undefined,
      )];
    }
    return adapted;
  }

  // bash -> workspace_shell: Android ShellToolUI reads content.{exitCode,stdout,stderr,timedOut}.
  if (executed) {
    if (error === null) {
      const details = workspaceDetails(output);
      const exitCode = typeof details?.exitCode === "number" ? details.exitCode : 0;
      adapted.output = [textEntry({ exitCode, stdout: joinedText(output), stderr: "", timedOut: false })];
    } else {
      // Put failure output text in stderr and parse exitCode/timedOut from status line.
      const failure = parseBashFailure(error);
      adapted.output = [textEntry({
        ...(failure.exitCode !== undefined ? { exitCode: failure.exitCode } : {}),
        stdout: "",
        stderr: error,
        timedOut: failure.timedOut,
      })];
    }
  }
  return adapted;
}
