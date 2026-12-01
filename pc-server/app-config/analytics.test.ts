// C3 regression: usage duration beacon credit clamping (invalid/negative -> 0, cap at 90s).
import { describe, expect, test } from "bun:test";

import { beaconCreditSeconds } from "./analytics";

describe("beaconCreditSeconds", () => {
  test("converts normal focused duration to seconds", () => {
    expect(beaconCreditSeconds(60_000)).toBe(60);
    expect(beaconCreditSeconds(5_000)).toBe(5);
    expect(beaconCreditSeconds(500)).toBe(0.5);
  });

  test("short fragmented beats record actual duration only", () => {
    expect(beaconCreditSeconds(1_000)).toBe(1);
  });

  test("clamps oversized intervals to 90s", () => {
    expect(beaconCreditSeconds(300_000)).toBe(90);
    expect(beaconCreditSeconds(Number.MAX_SAFE_INTEGER)).toBe(90);
  });

  test("returns 0 for invalid and non-positive inputs", () => {
    expect(beaconCreditSeconds(0)).toBe(0);
    expect(beaconCreditSeconds(-5_000)).toBe(0);
    expect(beaconCreditSeconds(Number.NaN)).toBe(0);
    expect(beaconCreditSeconds(Infinity)).toBe(0);
  });
});
