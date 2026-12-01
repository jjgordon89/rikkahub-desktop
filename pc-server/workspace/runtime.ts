import { isToolAllowedInPlanMode } from "../agents/agent-mode";
// workspace/runtime.ts — Workspace tool runtime (M1-4: mount check + execution dispatch)
// Responsibility: connects conversation -> workspace -> pi tool instances:
//   Declarations: openAiWorkspaceTools(conversation) emits tool declarations (since P6 only consumed by
//     pi-engine/workspace-tools customTools assembly; chat engine mount point is retired);
//   Execution: executeWorkspaceToolCore(name, args, ctx) is the single guard+execution core (pi engine
//     customTools consumes raw WorkspaceToolOutput, see pi-engine/workspace-tools.ts;
//     runWorkspaceTool's ToolResult adapter remains only as a defensive path if a hallucinated tool name
//     is dispatched via tools/execution, returning "workspace unavailable").
// Approval matrix lives in tools/approval.ts (pure functions in ./approval.ts); path boundary in ./boundary.ts;
// Tool cores under ./tools/ are verbatim ports from pi; this layer duplicates none of their logic.

import { existsSync, mkdirSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Conversation, JsonValue, TextPart, ToolOutputEntry, Workspace } from "../foundation/types";
import { getConversation } from "../conversations";
import { addLog } from "../api/logs";
import { state } from "../persistence/json-store";
import { getWorkspace, touchWorkspaceAccess, workspaceStatus, workspaceTmpDir } from "./index";
import {
  assertInsideWorkspace,
  createBoundedEditOperations,
  createBoundedFindOperations,
  createBoundedGrepOperations,
  createBoundedLsOperations,
  createBoundedWriteOperations,
  createWideEditOperations,
  createWideReadOperations,
  createWideWriteOperations,
} from "./boundary";
import { findDangerousCommandReason, isWorkspaceToolName, type WorkspaceToolName } from "./approval";
import { createReadTool } from "./tools/read";
import { createWriteTool } from "./tools/write";
import { createEditTool } from "./tools/edit";
import { createBashTool, type BashOperations, type BashToolInput } from "./tools/bash";
import { createSandboxedBashOperations } from "./sandboxing/runners";
import { sweepWorkspaceReservedNameArtifacts } from "./files";
import { createGrepTool } from "./tools/grep";
import { createFindTool } from "./tools/find";
import { createLsTool } from "./tools/ls";
import { getShellConfig, resetShellConfigCache } from "./tools/shell";
import type { WorkspaceToolDefinition, WorkspaceToolOutput } from "./tools/types";

// ----- Shell availability probe (process-level cache; Windows without Git Bash -> bash tool not mounted, §5.1) -----

let shellProbe: { available: boolean; error?: string } | null = null;

export function shellAvailability(): { available: boolean; error?: string } {
  if (!shellProbe) {
    try {
      // Empty string -> undefined for auto-detect; non-empty = user-specified bash path (highest priority).
      // Optional chaining matches workspace/index.ts: state may be uninitialized in tests -> undefined.
      getShellConfig(state?.settings?.shellPath || undefined);
      shellProbe = { available: true };
    } catch (err) {
      shellProbe = { available: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return shellProbe;
}

/** Triggered from UI after installing Git Bash; also used in tests. Clears shell.ts validation cache too. */
export function refreshShellAvailability(): void {
  shellProbe = null;
  resetShellConfigCache();
}

// ----- Conversation -> workspace runtime resolution -----

export interface WorkspaceRuntime {
  workspace: Workspace;
  /** Boundary root (absolute path) */
  root: string;
  /** Conversation cwd (always inside root; self-heals to root if deleted) */
  cwd: string;
}

/** Three gates for an active workspace: exists, root dir intact, trust gate passed. Returns human-readable reason if unavailable. */
function workspaceUnavailableReason(workspace: Workspace | null): string | null {
  if (!workspace) return "the workspace bound to this conversation no longer exists";
  if (workspaceStatus(workspace) === "missing") {
    return `the workspace root folder is missing (${workspace.root})`;
  }
  if (workspace.type === "folder" && workspace.trustedAt == null) {
    return "the workspace folder has not been trusted yet — the user must confirm trust first";
  }
  return null;
}

function resolveCwd(workspace: Workspace, workspaceCwd: string | null | undefined): string {
  const raw = String(workspaceCwd ?? "").trim();
  if (!raw) return workspace.root;
  // By contract workspaceCwd is an absolute path inside root; resolve relative values against root (tolerant of imported data).
  const absolute = isAbsolute(raw) ? raw : resolve(workspace.root, raw);
  try {
    const safe = assertInsideWorkspace(absolute, workspace.root);
    // Self-heal cwd back to root if deleted (e.g. by the agent) instead of failing all subsequent tools.
    return existsSync(safe) ? safe : workspace.root;
  } catch {
    return workspace.root;
  }
}

/** Silent mount check: returns null if unavailable without throwing — tool declarations run on every request hot path. */
export function workspaceRuntimeForConversation(
  conversation: Pick<Conversation, "workspaceId" | "workspaceCwd"> | null | undefined,
): WorkspaceRuntime | null {
  const workspaceId = conversation?.workspaceId;
  if (!workspaceId) return null;
  const workspace = getWorkspace(workspaceId);
  if (workspaceUnavailableReason(workspace)) return null;
  return { workspace: workspace!, root: workspace!.root, cwd: resolveCwd(workspace!, conversation?.workspaceCwd) };
}

// ----- Tool instance construction (pi core + bounded Operations) -----

/** Default pi tool order (system-prompt.ts: ["read","bash","edit","write"]); shared by declarations and prompt.
 *  Mounts pure-TS grep/find/ls fallbacks when bash is unavailable (omitted when bash works
 *  to avoid diluting the tool surface; matches pi's default tool set). */
export function mountedWorkspaceToolNames(): WorkspaceToolName[] {
  return shellAvailability().available
    ? ["read", "bash", "edit", "write"]
    : ["read", "edit", "write", "grep", "find", "ls"];
}

/** Boundary width selection (permission tier redesign, paired with workspace/approval.ts):
 *  - read is wide across all tiers (non-destructive, out-of-workspace reads need no approval; skills/tmp
 *    are naturally readable, removing the old multi-root mechanism);
 *  - write/edit uses wide boundary iff user explicitly approved this call (informed consent for out-of-workspace write) or
 *    tier is full_access (unrestricted filesystem access); otherwise strict boundary (realpath assertion) —
 *    symlink escapes missed by lexical approval checks are caught and rejected by the strict boundary;
 *  - wide boundary passes through inside and outside workspace (boundary.ts,
 *    no denylist in full_access; users weigh write risks on the approval card). */
function buildWorkspaceTool(
  name: WorkspaceToolName,
  runtime: WorkspaceRuntime,
  wideWrite = false,
): WorkspaceToolDefinition<unknown, unknown> {
  switch (name) {
    case "read":
      return createReadTool(runtime.cwd, {
        operations: createWideReadOperations(),
      }) as WorkspaceToolDefinition<unknown, unknown>;
    case "write":
      return createWriteTool(runtime.cwd, {
        operations: wideWrite ? createWideWriteOperations(runtime.root) : createBoundedWriteOperations(runtime.root),
      }) as WorkspaceToolDefinition<unknown, unknown>;
    case "edit":
      return createEditTool(runtime.cwd, {
        operations: wideWrite ? createWideEditOperations(runtime.root) : createBoundedEditOperations(runtime.root),
      }) as WorkspaceToolDefinition<unknown, unknown>;
    case "bash": {
      // tmp/ stores spilled oversized outputs; declaration assembly also calls this (hot path), so guard with existsSync
      const tmpDir = workspaceTmpDir(runtime.workspace.id);
      if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
      // Pass through custom shellPath (empty -> undefined = auto-detect); same source as shellAvailability.
      // Optional chaining: defaults to undefined (auto-detect) in tests/uninitialized state.
      const shellPath = state?.settings?.shellPath || undefined;
      return createBashTool(runtime.cwd, {
        tempFileDir: tmpDir,
        shellPath,
        // Issue #4 (2.0.0 beta): bash commands or spawned native processes (e.g. bun node:fs relative writes)
        // may leave Windows reserved device-name files in cwd; sweep origin after execution.
        operations: withReservedNameSweep(
          createSandboxedBashOperations(runtime.workspace.sandboxBackend || "local", {
            shellPath,
            wslDistro: runtime.workspace.sandboxBackend === "wsl" ? runtime.workspace.sandboxImage || undefined : undefined,
            dockerImage: runtime.workspace.sandboxBackend === "docker" ? runtime.workspace.sandboxImage || undefined : undefined,
          }),
        ),
      }) as WorkspaceToolDefinition<unknown, unknown>;
    }
    case "grep":
      return createGrepTool(runtime.cwd, { operations: createBoundedGrepOperations(runtime.root) }) as WorkspaceToolDefinition<unknown, unknown>;
    case "find":
      return createFindTool(runtime.cwd, { operations: createBoundedFindOperations(runtime.root) }) as WorkspaceToolDefinition<unknown, unknown>;
    case "ls":
      return createLsTool(runtime.cwd, { operations: createBoundedLsOperations(runtime.root) }) as WorkspaceToolDefinition<unknown, unknown>;
  }
}

/** Model-facing tool declarations (OpenAI function shape, matching tools/definitions.ts).
 *  Conditional mount: non-workspace or unavailable -> empty array (stable within conversation, §9.2). */
export function openAiWorkspaceTools(
  conversation: Pick<Conversation, "workspaceId" | "workspaceCwd"> | null | undefined,
): Array<Record<string, JsonValue>> {
  const runtime = workspaceRuntimeForConversation(conversation);
  if (!runtime) return [];
  return mountedWorkspaceToolNames().map((name) => {
    const tool = buildWorkspaceTool(name, runtime);
    return {
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters as JsonValue,
      },
    } as Record<string, JsonValue>;
  });
}

// ----- Execution dispatch -----

/** Hard bash timeout cap in seconds (§5.1): pi has no default timeout, so PC adds a 30min safety cap —
 *  omitted -> cap; provided -> clamped to cap (invalid values pass through to pi core for error reporting). */
export const BASH_HARD_TIMEOUT_SECONDS = 30 * 60;

export function clampBashTimeoutSeconds(timeout: number | undefined): number {
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) return BASH_HARD_TIMEOUT_SECONDS;
  return Math.min(timeout, BASH_HARD_TIMEOUT_SECONDS);
}

/** details may contain full-file diffs; truncate before persistence/broadcast to protect payloads and UI rendering (§4.5).
 *  Exported since P3: pi engine customTools packs details for the event bridge to restore part metadata using
 *  the same truncation rules as the chat engine. */
const DETAILS_TEXT_CAP = 100_000;

export function jsonSafeDetails(details: unknown): Record<string, JsonValue> | null {
  if (details == null || typeof details !== "object") return null;
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(details as Record<string, unknown>)) {
    if (value === undefined) continue;
    if (typeof value === "string" && value.length > DETAILS_TEXT_CAP) {
      out[key] = `${value.slice(0, DETAILS_TEXT_CAP)}\n[... truncated]`;
      continue;
    }
    try {
      out[key] = JSON.parse(JSON.stringify(value)) as JsonValue;
    } catch {
      // Drop non-serializable fields (details only serve rendering/export, not correctness)
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Convert pi WorkspaceToolOutput -> dispatcher ToolResult (output array goes straight to toolResultToParts first branch).
 *  Structured details attach to first text part's metadata.workspace (extension point in parts.ts),
 *  consumed by M2 renderer and M3 Android export adapter. Images go via fileCreations for unified persistence. */
function toToolResult(
  name: WorkspaceToolName,
  result: WorkspaceToolOutput<unknown>,
): { output: ToolOutputEntry[]; fileCreations?: Array<{ data: string; mime: string; prefix: string }> } {
  const output: ToolOutputEntry[] = [];
  const fileCreations: Array<{ data: string; mime: string; prefix: string }> = [];
  const details = jsonSafeDetails(result.details);
  let detailsAttached = false;
  for (const item of result.content) {
    if (item.type === "text") {
      const part: TextPart = { type: "text", text: item.text };
      if (details && !detailsAttached) {
        part.metadata = { workspace: { tool: name, details } };
        detailsAttached = true;
      }
      output.push(part);
    } else {
      fileCreations.push({ data: item.data, mime: item.mimeType, prefix: "workspace-read" });
    }
  }
  if (details && !detailsAttached) {
    output.push({ type: "text", text: "", metadata: { workspace: { tool: name, details } } });
  }
  return { output, ...(fileCreations.length ? { fileCreations } : {}) };
}

function requireStringArg(args: Record<string, JsonValue>, key: string, tool: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Tool '${tool}' requires a non-empty string argument '${key}'.`);
  }
  return value;
}

function optionalNumberArg(args: Record<string, JsonValue>, key: string): number | undefined {
  const value = args[key];
  if (value == null) return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function logWorkspaceToolCall(
  runtime: WorkspaceRuntime,
  name: string,
  args: Record<string, JsonValue>,
  started: number,
  outcome: { ok: true; summary: string } | { ok: false; error: string },
): void {
  // Logging is side-channel observability and must never crash tool execution (including in tests without global state).
  try {
    addLog({
      providerId: "workspace",
      providerName: runtime.workspace.name,
      url: `workspace://${runtime.workspace.id}/${name}`,
      ok: outcome.ok,
      status: outcome.ok ? 200 : 500,
      kind: "tool:workspace",
      durationMs: Date.now() - started,
      method: "TOOL",
      requestBody: JSON.stringify(args).slice(0, 4_000),
      ...(outcome.ok ? { responseBody: outcome.summary.slice(0, 4_000) } : { error: outcome.error.slice(0, 4_000) }),
    });
  } catch {
    // Ignore: observability failure does not escalate
  }
}

export interface WorkspaceToolCoreContext {
  conversationId?: string;
  /** Explicit user approval for this call (dangerous command consent + wide boundary for write/edit). */
  userApproved?: boolean;
  signal?: AbortSignal;
  /** Partial output during execution (pi onUpdate full-snapshot semantics, bash self-throttles at 100ms; ignored by others). */
  onUpdate?: (partial: WorkspaceToolOutput<unknown>) => void;
}

/** Workspace tool guard + execution core (single implementation shared by chat engine and pi engine).
 *  Guard chain: conversation ownership -> three workspace gates -> (bash) shell availability + dangerous command check -> pi core.
 *  Stale historical calls (unbound conversation / deleted workspace) hit the guard and throw back to the model,
 *  matching search_web's disabled guard semantics (execution.ts:87). */
export async function executeWorkspaceToolCore(
  name: string,
  args: Record<string, JsonValue>,
  context?: WorkspaceToolCoreContext,
): Promise<WorkspaceToolOutput<unknown>> {
  if (!isWorkspaceToolName(name)) throw new Error(`Unknown workspace tool: ${name}`);
  const conversation = context?.conversationId ? getConversation(context.conversationId) : null;
  if (!conversation?.workspaceId) {
    throw new Error(
      `Tool '${name}' is only available in workspace conversations. This conversation is not bound to a workspace — stop calling workspace tools.`,
    );
  }
  const workspace = getWorkspace(conversation.workspaceId);
  if (conversation?.agentMode === "plan" && !isToolAllowedInPlanMode(name)) {
    throw new Error(`Tool '${name}' is locked in Plan Mode. In Plan Mode, you may only inspect the workspace and gather context. Once your plan is ready, invoke 'propose_plan' for user review and approval to switch to Build Mode.`);
  }
  const unavailable = workspaceUnavailableReason(workspace);
  if (unavailable) throw new Error(`Workspace tools are unavailable: ${unavailable}.`);
  const runtime: WorkspaceRuntime = { workspace: workspace!, root: workspace!.root, cwd: resolveCwd(workspace!, conversation.workspaceCwd) };

  if (name === "bash") {
    const shell = shellAvailability();
    if (!shell.available) {
      throw new Error(`The bash tool is unavailable on this machine: ${shell.error ?? "no bash shell found"}`);
    }
    const command = requireStringArg(args, "command", name);
    const dangerReason = findDangerousCommandReason(command);
    if (dangerReason && !context?.userApproved && runtime.workspace.permissionPreset !== "full_access") {
      // Execution-layer dangerous command fallback: normally confirm_each/balanced dangerous
      // commands pause on a pending card and pass with userApproved; reaching here means
      // approval was bypassed (e.g. stale replay), so reject per tier. full_access
      // allows unrestricted operations without blocking (user opted in).
      throw new Error(
        `Command blocked by safety policy: it matches a destructive pattern (${dangerReason}) and was NOT executed. ` +
          `Ask the user to approve it explicitly, or ask them to run it manually.`,
      );
    }
  }

  const started = Date.now();
  touchWorkspaceAccess(runtime.workspace.id);
  try {
    const tool = buildWorkspaceTool(
      name,
      runtime,
      context?.userApproved === true || runtime.workspace.permissionPreset === "full_access",
    );
    let input: unknown;
    switch (name) {
      case "read":
        input = {
          path: requireStringArg(args, "path", name),
          offset: optionalNumberArg(args, "offset"),
          limit: optionalNumberArg(args, "limit"),
        };
        break;
      case "write":
        input = { path: requireStringArg(args, "path", name), content: String(args.content ?? "") };
        break;
      case "edit":
        // prepareEditArguments repairs argument shapes inside tool core (legacy top-level oldText / JSON-stringified edits)
        input = args;
        break;
      case "bash":
        input = { command: String(args.command), timeout: clampBashTimeoutSeconds(optionalNumberArg(args, "timeout")) } satisfies BashToolInput;
        break;
    }
    const result = await tool.execute(input, context?.signal, context?.onUpdate);
    const summary = result.content
      .map((entry) => (entry.type === "text" ? entry.text : ""))
      .join("\n");
    logWorkspaceToolCall(runtime, name, args, started, { ok: true, summary });
    return result;
  } catch (err) {
    logWorkspaceToolCall(runtime, name, args, started, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

/** Chat engine execution entry (dispatched from executeToolCall): maps core output to dispatcher ToolResult
 *  (details on first text part metadata, images via fileCreations). pi engine does not use this —
 *  it consumes the raw core shape (pi-engine/workspace-tools.ts). */
export async function runWorkspaceTool(
  name: string,
  args: Record<string, JsonValue>,
  context?: {
    conversationId?: string;
    userApproved?: boolean;
    signal?: AbortSignal;
    onToolPartialOutput?: (output: ToolOutputEntry[]) => void;
  },
): Promise<{ output: ToolOutputEntry[]; fileCreations?: Array<{ data: string; mime: string; prefix: string }> }> {
  const onPartial = context?.onToolPartialOutput;
  const result = await executeWorkspaceToolCore(name, args, {
    conversationId: context?.conversationId,
    userApproved: context?.userApproved,
    signal: context?.signal,
    // Write back partial bash output (full snapshot); other tool cores ignore onUpdate
    onUpdate: onPartial ? (partial) => onPartial(toToolResult(name as WorkspaceToolName, partial).output) : undefined,
  });
  return toToolResult(name as WorkspaceToolName, result);
}
/** Issue #4: bash Operations wrapper — sweeps top-level Windows reserved device-name leftovers in cwd after execution
 *  (runs regardless of success/failure/timeout/abort, as leftovers can be created on any path). */
function withReservedNameSweep(ops: BashOperations): BashOperations {
  return {
    exec: async (command, cwd, options) => {
      try {
        return await ops.exec(command, cwd, options);
      } finally {
        sweepWorkspaceReservedNameArtifacts(cwd);
      }
    },
  };
}
