// inference-engine/ask-user-flow.ts — ask_user suspension lifecycle (engine-agnostic convergence layer, T2).
//
// Structurally identical to approval-flow.gateToolApproval, except the gate resolution also carries
// the user's answer payload back to the in-flight execute call. Generalizes the existing run-and-suspend
// primitive built for pi tool approvals.
//
// The chat engine does not use this gate: its ask_user uses a two-phase pending sentinel -> pause ->
// /tool-approval -> resume flow reading answers from persisted parts. This module serves run-and-suspend
// engines (pi and future engines that suspend inside execute).
//
// Discipline: zero pi imports, no direct parts/SQLite/SSE persistence — sink events are applied centrally.

import type { GenerationEventSink } from "./events";
import { waitForToolApproval } from "./approval-gate";
import { awaitingApproval } from "../conversations/generation-state";
import { parseAskUserAnswer, type AskUserAnswerMap } from "../tools/ask-user";

export type AskUserResolution =
  | { kind: "answered"; answers: AskUserAnswerMap }
  | { kind: "denied"; reason: string };
// Abort is not a variant: throws AbortError (verbatim with gateToolApproval) so the engine records interruption.

export interface AskUserFlowContext {
  conversationId: string;
  toolCallId: string;
  sink: GenerationEventSink;
  signal?: AbortSignal;
  /** Status bar / desktop notification summary (first question stem, truncated). */
  summary?: string;
}

/** Suspend the current ask_user tool call until answered, denied, or aborted via approval-gate:
 *  answered -> resolves card to answered and returns parsed answer map; denied -> resolves card to denied
 *  and throws legacy contract error; aborted -> resolves card to denied (never left pending) then throws AbortError. */
export async function gateAskUser(ctx: AskUserFlowContext): Promise<AskUserResolution> {
  ctx.sink({ kind: "tool_approval_updated", toolCallId: ctx.toolCallId, approvalState: { type: "pending" } });
  awaitingApproval.set(ctx.conversationId, {
    startedAt: Date.now(),
    toolName: "ask_user",
    ...(ctx.summary ? { summary: ctx.summary } : {}),
  });
  ctx.sink({
    kind: "engine_status",
    status: {
      busy: true,
      phase: "awaiting_approval",
      startedAt: Date.now(),
      toolCallId: ctx.toolCallId,
      toolName: "ask_user",
      ...(ctx.summary ? { summary: ctx.summary } : {}),
    },
  });
  let decision;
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
    const reason = (decision.reason ?? "").trim() || "No reason provided";
    ctx.sink({
      kind: "tool_approval_updated",
      toolCallId: ctx.toolCallId,
      approvalState: { type: "denied", reason },
    });
    throw new Error(`Tool execution denied by user. Reason: ${reason}`);
  }
  const answer = decision.answer ?? "";
  ctx.sink({
    kind: "tool_approval_updated",
    toolCallId: ctx.toolCallId,
    approvalState: { type: "answered", answer },
  });
  return { kind: "answered", answers: parseAskUserAnswer(answer) };
}
