// inference-engine/approval-gate.test.ts — Unit tests for in-flight approval waiter registry.
import { describe, expect, test } from "bun:test";
import {
  clearToolApprovalWaiters,
  pendingToolApprovalCount,
  resolveToolApproval,
  waitForToolApproval,
} from "./approval-gate";

describe("approval-gate waiter/decision coordination", () => {
  test("approval decision wakes waiter and unregisters", async () => {
    const wait = waitForToolApproval("conv-a", "call-1");
    expect(pendingToolApprovalCount()).toBe(1);
    expect(resolveToolApproval("conv-a", "call-1", { approved: true })).toBe(true);
    await expect(wait).resolves.toEqual({ approved: true });
    expect(pendingToolApprovalCount()).toBe(0);
  });

  test("denial decision carries reason", async () => {
    const wait = waitForToolApproval("conv-a", "call-2");
    expect(resolveToolApproval("conv-a", "call-2", { approved: false, reason: "dangerous op" })).toBe(true);
    await expect(wait).resolves.toEqual({ approved: false, reason: "dangerous op" });
  });

  test("returns false when no waiter is registered", () => {
    expect(resolveToolApproval("conv-a", "call-ghost", { approved: true })).toBe(false);
  });

  test("abort signal rejects with AbortError and unregisters; late decision returns false", async () => {
    const controller = new AbortController();
    const wait = waitForToolApproval("conv-b", "call-3", controller.signal);
    controller.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
    expect(pendingToolApprovalCount()).toBe(0);
    expect(resolveToolApproval("conv-b", "call-3", { approved: true })).toBe(false);
  });

  test("pre-aborted signal rejects immediately without registering", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(waitForToolApproval("conv-b", "call-4", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(pendingToolApprovalCount()).toBe(0);
  });

  test("duplicate key aborts old waiter and hands off to new waiter", async () => {
    const stale = waitForToolApproval("conv-c", "call-5");
    const fresh = waitForToolApproval("conv-c", "call-5");
    await expect(stale).rejects.toMatchObject({ name: "AbortError" });
    expect(resolveToolApproval("conv-c", "call-5", { approved: true })).toBe(true);
    await expect(fresh).resolves.toEqual({ approved: true });
  });

  test("clearToolApprovalWaiters clears only target conversation", async () => {
    const mine = waitForToolApproval("conv-d", "call-6");
    const other = waitForToolApproval("conv-e", "call-7");
    clearToolApprovalWaiters("conv-d");
    await expect(mine).rejects.toMatchObject({ name: "AbortError" });
    expect(pendingToolApprovalCount()).toBe(1);
    expect(resolveToolApproval("conv-e", "call-7", { approved: true })).toBe(true);
    await expect(other).resolves.toEqual({ approved: true });
    expect(pendingToolApprovalCount()).toBe(0);
  });
});
