// inference-engine/approval-flow.ts — Tool approval lifecycle (extracted in P4, moved out of pi-engine in T2)
//
// Single source of truth: pending card -> approval-gate wait -> approve/deny/abort convergence.
// Consumers: pi engine's workspace-tools (7 workspace tools) and general-tools (MCP bridge / general tools).
// Callers only differ in approval policy (workspace 3-tier matrix vs MCP rules), passed as an argument;
// the lifecycle itself has zero forks.
//
// Role (T2): engine-agnostic approval lifecycle shared across engines (pi/chat/subprocess);
// lives alongside approval-gate and events.ts in the engine-neutral convergence layer.
//
//
// Rule: zero pi imports, does not touch parts/SQLite/SSE directly
// — sink events are persisted by the applier.

import type { ToolApprovalState } from "../foundation/types";
import type { GenerationEventSink } from "./events";
import { waitForToolApproval } from "./approval-gate";
import { awaitingApproval } from "../conversations/generation-state";

export interface ApprovalFlowContext {
  conversationId: string;
  toolCallId: string;
  sink: GenerationEventSink;
  signal?: AbortSignal;
  /** Domain 4-1: tool name and truncated target summary (command/path) for notifications/status. */
  toolName?: string;
  summary?: string;
}

/** Run the approval lifecycle. Non-pending (e.g. auto) returns false immediately (no approval needed);
 *  pending waits on a card: approved -> settles approved and returns true (userApproved consent);
 *  denied -> settles denied and throws contract message (mapped to {error}, matching chat engine);
 *  aborted -> settles denied (never left pending) and rethrows AbortError. */
export async function gateToolApproval(approval: ToolApprovalState, ctx: ApprovalFlowContext): Promise<boolean> {
  if (approval.type !== "pending") return false;
  ctx.sink({ kind: "tool_approval_updated", toolCallId: ctx.toolCallId, approvalState: approval });
  // Domain 4-1: register conversation-level "awaiting approval" state while waiting — SSE reconnect
  // snapshots and desktop notifications rely on this registry (engine_status frames are transient).
  // Always unregister on decision/abort/finally so no stale waiting state remains.
  //
  awaitingApproval.set(ctx.conversationId, {
    startedAt: Date.now(),
    ...(ctx.toolName ? { toolName: ctx.toolName } : {}),
    ...(ctx.summary ? { summary: ctx.summary } : {}),
  });
  ctx.sink({
    kind: "engine_status",
    status: {
      busy: true,
      phase: "awaiting_approval",
      startedAt: Date.now(),
      toolCallId: ctx.toolCallId,
      ...(ctx.toolName ? { toolName: ctx.toolName } : {}),
      ...(ctx.summary ? { summary: ctx.summary } : {}),
    },
  });
  let decision: { approved: boolean; reason?: string };
  try {
    decision = await waitForToolApproval(ctx.conversationId, ctx.toolCallId, ctx.signal);
  } catch (err) {
    awaitingApproval.delete(ctx.conversationId);
    ctx.sink({ kind: "engine_status", status: { busy: false } });
    ctx.sink({
      kind: "tool_approval_updated",
      toolCallId: ctx.toolCallId,
      approvalState: { type: "denied", reason: "Generation stopped before the approval decision" },
    });
    throw err;
  }
  awaitingApproval.delete(ctx.conversationId);
  ctx.sink({ kind: "engine_status", status: { busy: false } });
  if (!decision.approved) {
    ctx.sink({
      kind: "tool_approval_updated",
      toolCallId: ctx.toolCallId,
      approvalState: { type: "denied", reason: decision.reason ?? "" },
    });
    const reason = (decision.reason ?? "").trim() || "No reason provided";
    throw new Error(`Tool execution denied by user. Reason: ${reason}`);
  }
  ctx.sink({ kind: "tool_approval_updated", toolCallId: ctx.toolCallId, approvalState: { type: "approved" } });
  return true;
}
