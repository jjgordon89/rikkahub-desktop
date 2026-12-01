// commands/registry.test.ts — Command registry availability matrix resolution
import { describe, expect, test } from "bun:test";

import { COMMAND_REGISTRY, resolveAvailableCommands } from "./registry";

describe("command registry: definition shape constraints", () => {
  test("command names are globally unique lowercase English (/name input, not localized)", () => {
    const names = COMMAND_REGISTRY.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9-]*$/);
  });
});

describe("availability matrix resolution (allowlist, disabled by default)", () => {
  test("chat mode: /compact, /plan, /build are available", () => {
    const commands = resolveAvailableCommands("chat");
    const names = commands.map((c) => c.name);
    expect(names).toContain("compact");
    expect(names).toContain("plan");
    expect(names).toContain("build");
  });

  test("pi workspace: /compact, /plan, /build are available", () => {
    const names = resolveAvailableCommands("pi").map((c) => c.name);
    expect(names).toContain("compact");
    expect(names).toContain("plan");
    expect(names).toContain("build");
  });

  test("engines not declared in the matrix are disabled by default (dsh/codex not enabled)", () => {
    expect(resolveAvailableCommands("dsh")).toEqual([]);
    expect(resolveAvailableCommands("codex")).toEqual([]);
  });

  test("open enum: any future engine kind is disabled by default, requiring explicit opt-in", () => {
    expect(resolveAvailableCommands("some-future-engine")).toEqual([]);
  });
});
