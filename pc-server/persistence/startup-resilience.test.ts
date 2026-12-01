// Full audit R1-1 regression tests: startup resilience suite.
// ① peekPreferredPortIn — Bun.serve now binds the port before loadState, selecting the port by lightly
//    peeking at state.json; any invalid input must safely fall back to null (default 8080) and never throw.
// ② startup-gate — readiness gate state machine: phase updates, freeze on ready, preserve reason on failure.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { peekPreferredPortIn } from "./json-store";
import {
  getStartupStatus,
  isStartupReady,
  markStartupFailed,
  markStartupReady,
  resetStartupGateForTests,
  setStartupPhase,
} from "../foundation/startup-gate";

describe("peekPreferredPortIn (R1-1 lightweight port peek before bind)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rikka-peek-"));
  const statePath = join(dir, "state.json");
  afterEach(() => rmSync(statePath, { force: true }));

  test("reads port from valid state.json", () => {
    writeFileSync(statePath, JSON.stringify({ settings: { preferredPort: 9090 } }));
    expect(peekPreferredPortIn(statePath)).toBe(9090);
  });

  test("missing file / corrupt JSON -> null (uses default port without throwing)", () => {
    expect(peekPreferredPortIn(join(dir, "missing.json"))).toBeNull();
    writeFileSync(statePath, "{ broken json");
    expect(peekPreferredPortIn(statePath)).toBeNull();
  });

  test("missing or invalid field (out of range / non-integer / wrong type) -> null", () => {
    writeFileSync(statePath, JSON.stringify({ settings: {} }));
    expect(peekPreferredPortIn(statePath)).toBeNull();
    writeFileSync(statePath, JSON.stringify({ settings: { preferredPort: 70000 } }));
    expect(peekPreferredPortIn(statePath)).toBeNull();
    writeFileSync(statePath, JSON.stringify({ settings: { preferredPort: "8080" } }));
    expect(peekPreferredPortIn(statePath)).toBeNull();
  });
});

describe("startup-gate (R1-1 startup readiness gate state machine)", () => {
  afterEach(() => resetStartupGateForTests());

  test("updates phase and progress, freezes as ready once ready", () => {
    expect(isStartupReady()).toBe(false);
    setStartupPhase("migrate-conversations", 200, 1000);
    expect(getStartupStatus()).toMatchObject({ ready: false, phase: "migrate-conversations", current: 200, total: 1000 });
    markStartupReady();
    expect(isStartupReady()).toBe(true);
    // Phase updates after ready are ignored (late migration progress callbacks cannot revert ready state)
    setStartupPhase("file-dedup", 1, 2);
    expect(getStartupStatus()).toMatchObject({ ready: true, phase: "ready" });
  });

  test("failure preserves reason for frontend display and is not overwritten by phase updates", () => {
    setStartupPhase("load-state");
    markStartupFailed("migration failed");
    expect(getStartupStatus()).toMatchObject({ ready: false, failed: true, error: "migration failed", phase: "load-state" });
    setStartupPhase("finalize");
    expect(getStartupStatus().phase).toBe("load-state");
  });
});
