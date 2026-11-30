// elapsed-seconds.test.ts — Tests for resolveElapsedSeconds.
// Missing finishedAt only ticks against `now` when `live` is true (generating/awaiting approval);
// orphan messages return null instead of ticking forever.
import { describe, expect, test } from "bun:test";

import { resolveElapsedSeconds } from "~/hooks/use-elapsed-since";

const T0 = 1_700_000_000_000;

describe("resolveElapsedSeconds", () => {
  test("with finishedAt: returns fixed delta in seconds", () => {
    expect(resolveElapsedSeconds(T0, T0 + 45_000, false, T0 + 10 * 60_000)).toBe(45);
  });

  test("with finishedAt and live=false: still returns fixed delta", () => {
    expect(resolveElapsedSeconds(T0, T0 + 45_000, true, T0 + 10 * 60_000)).toBe(45);
  });

  test("rounds sub-second fixed delta up to 1s", () => {
    expect(resolveElapsedSeconds(T0, T0 + 400, true, T0 + 5_000)).toBe(1);
  });

  test("missing finishedAt + live: ticks against now", () => {
    expect(resolveElapsedSeconds(T0, null, true, T0 + 33_000)).toBe(33);
  });

  test("missing finishedAt + live: returns null under 1s (no 0s flash)", () => {
    expect(resolveElapsedSeconds(T0, null, true, T0 + 400)).toBeNull();
  });

  test("missing finishedAt + not live: returns null for orphan card", () => {
    // Core assertion for #59: historical/restarted orphan messages always return null regardless of now.
    expect(resolveElapsedSeconds(T0, null, false, T0 + 365 * 24 * 3600_000)).toBeNull();
  });

  test("prefers finishedAt even when live=false", () => {
    expect(resolveElapsedSeconds(T0, T0 + 45_000, false, T0 + 999_999)).toBe(45);
  });
});
