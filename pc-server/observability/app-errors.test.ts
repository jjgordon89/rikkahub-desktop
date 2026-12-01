// Unit tests for unified error reporting channel: ring buffer, storm dedup, broadcast injection & fault isolation.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { clearAppErrors, initAppErrorBroadcast, installProcessSafetyNet, recentAppErrors, reportError } from "./app-errors";

// Ring buffer is module-global: clear in beforeEach to isolate entries from prior test files.
beforeEach(() => {
  clearAppErrors();
  initAppErrorBroadcast(() => {});
});

afterEach(() => {
  clearAppErrors();
  initAppErrorBroadcast(() => {});
  setSystemTime();
});

describe("reportError", () => {
  test("entries appear in snapshot newest-first with Error stack as detail", () => {
    const err = new Error("boom");
    reportError("backup", "warn", "first");
    reportError("provider", "error", "second", err);
    const recent = recentAppErrors();
    expect(recent.map((e) => e.message)).toEqual(["second", "first"]);
    expect(recent[0]!.severity).toBe("error");
    expect(recent[0]!.domain).toBe("provider");
    expect(recent[0]!.count).toBe(1);
    expect(recent[0]!.detail).toContain("boom");
  });

  test("deduplicates same domain+message within 30s window without re-broadcasting", () => {
    const broadcasts: string[] = [];
    initAppErrorBroadcast((entry) => broadcasts.push(entry.message));
    setSystemTime(new Date(1_000_000));
    reportError("network", "warn", "jitter");
    setSystemTime(new Date(1_000_000 + 10_000));
    reportError("network", "warn", "jitter");
    reportError("network", "warn", "jitter");
    const recent = recentAppErrors();
    expect(recent).toHaveLength(1);
    expect(recent[0]!.count).toBe(3);
    expect(recent[0]!.at).toBe(1_000_000 + 10_000);
    expect(broadcasts).toEqual(["jitter"]);
  });

  test("creates new entry and re-broadcasts after window expires", () => {
    const broadcasts: string[] = [];
    initAppErrorBroadcast((entry) => broadcasts.push(entry.message));
    setSystemTime(new Date(1_000_000));
    reportError("network", "warn", "jitter");
    setSystemTime(new Date(1_000_000 + 31_000));
    reportError("network", "warn", "jitter");
    expect(recentAppErrors()).toHaveLength(2);
    expect(broadcasts).toEqual(["jitter", "jitter"]);
  });

  test("does not merge same message across different domains", () => {
    setSystemTime(new Date(1_000_000));
    reportError("network", "warn", "failed");
    reportError("backup", "warn", "failed");
    expect(recentAppErrors()).toHaveLength(2);
  });

  test("merges coded entries by code+params and exposes code/params", () => {
    setSystemTime(new Date(1_000_000));
    reportError("internal", "error", "API error: /api/a", undefined, "api_exception", { path: "/api/a" });
    reportError("internal", "error", "API error: /api/a", undefined, "api_exception", { path: "/api/a" });
    reportError("internal", "error", "API error: /api/b", undefined, "api_exception", { path: "/api/b" });
    const recent = recentAppErrors();
    expect(recent).toHaveLength(2);
    expect(recent[1]!.count).toBe(2);
    expect(recent[1]!.code).toBe("api_exception");
    expect(recent[1]!.params).toEqual({ path: "/api/a" });
  });

  test("ring buffer caps at 200 entries, dropping oldest on overflow", () => {
    setSystemTime(new Date(1_000_000));
    for (let i = 0; i < 205; i++) {
      // Distinct messages to avoid dedup
      reportError("internal", "info", `entry-${i}`);
    }
    const recent = recentAppErrors();
    expect(recent).toHaveLength(200);
    expect(recent[0]!.message).toBe("entry-204");
    expect(recent[199]!.message).toBe("entry-5");
  });

  test("broadcast callback error does not break reporting", () => {
    initAppErrorBroadcast(() => {
      throw new Error("bad client");
    });
    expect(() => reportError("internal", "info", "safe")).not.toThrow();
    expect(recentAppErrors()).toHaveLength(1);
  });
});

// Audit 4-2 regression: process safety net routes top-level exceptions to app-errors instead of exiting.
describe("installProcessSafetyNet", () => {
  test("registers both handlers idempotently and reports without throwing", () => {
    const beforeEx = process.listeners("uncaughtException").length;
    const beforeRej = process.listeners("unhandledRejection").length;
    installProcessSafetyNet();
    installProcessSafetyNet(); // idempotent
    const exAdded = process.listeners("uncaughtException").slice(beforeEx);
    const rejAdded = process.listeners("unhandledRejection").slice(beforeRej);
    try {
      expect(exAdded).toHaveLength(1);
      expect(rejAdded).toHaveLength(1);
      expect(() => (exAdded[0] as (e: Error) => void)(new Error("timer exploded"))).not.toThrow();
      expect(() => (rejAdded[0] as (r: unknown) => void)("unhandled rejection")).not.toThrow();
      const msgs = recentAppErrors().map((e) => e.message);
      expect(msgs.some((m) => m.includes("Uncaught exception"))).toBe(true);
      expect(msgs.some((m) => m.includes("Unhandled Promise rejection"))).toBe(true);
    } finally {
      for (const fn of exAdded) process.removeListener("uncaughtException", fn as never);
      for (const fn of rejAdded) process.removeListener("unhandledRejection", fn as never);
    }
  });
});
