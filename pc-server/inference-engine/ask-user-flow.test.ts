// inference-engine/ask-user-flow.test.ts — Tests for gateAskUser suspend/resume lifecycle.
import { describe, expect, test } from "bun:test";
import { gateAskUser } from "./ask-user-flow";
import { pendingToolApprovalCount, resolveToolApproval } from "./approval-gate";
import { awaitingApproval } from "../conversations/generation-state";
import { serializeAskUserAnswer } from "../tools/ask-user";
import type { GenerationEvent } from "./events";

function fixture(conversationId: string) {
  const events: GenerationEvent[] = [];
  return {
    events,
    ctx: (toolCallId: string, signal?: AbortSignal) => ({
      conversationId,
      toolCallId,
      sink: (event: GenerationEvent) => void events.push(event),
      ...(signal ? { signal } : {}),
      summary: "Q1",
    }),
  };
}

const approvalStates = (events: GenerationEvent[]) =>
  events.filter((e) => e.kind === "tool_approval_updated").map((e) => e.approvalState);

describe("gateAskUser lifecycle", () => {
  test("answered: resolves with parsed answers, marks card answered, clears waiter", async () => {
    const { events, ctx } = fixture("conv-answered");
    const before = pendingToolApprovalCount();
    const running = gateAskUser(ctx("call-1"));
    await Bun.sleep(10);

    expect(approvalStates(events)).toEqual([{ type: "pending" }]);
    expect(awaitingApproval.has("conv-answered")).toBe(true);
    expect(pendingToolApprovalCount()).toBe(before + 1);

    const payload = serializeAskUserAnswer({ q1: "Option A, extra note" });
    expect(resolveToolApproval("conv-answered", "call-1", { approved: true, answer: payload })).toBe(true);

    const resolution = await running;
    expect(resolution).toEqual({ kind: "answered", answers: { q1: "Option A, extra note" } });
    expect(approvalStates(events).at(-1)).toEqual({ type: "answered", answer: payload });
    expect(awaitingApproval.has("conv-answered")).toBe(false);
    expect(pendingToolApprovalCount()).toBe(before);
  });

  test("denied: marks card denied, throws denial error, clears waiter", async () => {
    const { events, ctx } = fixture("conv-denied");
    const running = gateAskUser(ctx("call-2"));
    await Bun.sleep(10);
    expect(resolveToolApproval("conv-denied", "call-2", { approved: false, reason: "declined" })).toBe(true);
    await expect(running).rejects.toThrow("Tool execution denied by user. Reason: declined");
    expect(approvalStates(events).at(-1)).toEqual({ type: "denied", reason: "declined" });
    expect(awaitingApproval.has("conv-denied")).toBe(false);
  });

  test("aborted: marks card denied and throws AbortError", async () => {
    const { events, ctx } = fixture("conv-abort");
    const controller = new AbortController();
    const running = gateAskUser(ctx("call-3", controller.signal));
    await Bun.sleep(10);
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
    expect(approvalStates(events).at(-1)).toEqual({
      type: "denied",
      reason: "Generation stopped before the approval decision",
    });
    expect(awaitingApproval.has("conv-abort")).toBe(false);
  });

  test("orphan decision returns false when no waiter is active", () => {
    expect(resolveToolApproval("conv-orphan", "no-such-call", { approved: true, answer: "{}" })).toBe(false);
  });
});
