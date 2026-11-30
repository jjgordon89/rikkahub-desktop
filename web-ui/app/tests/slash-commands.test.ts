// tests/slash-commands.test.ts — Pure frontend slash command parsers
import { describe, expect, test } from "bun:test";

import { filterSlashCommands, parseSlashCommand, slashMenuQuery, type SlashCommandDto } from "~/lib/slash-commands";

const compact: SlashCommandDto = { name: "compact", hasArgument: true, executionTarget: "server" };
const copy: SlashCommandDto = { name: "copy", hasArgument: false, executionTarget: "client" };
const commands = [compact, copy];

describe("slashMenuQuery: menu trigger detection", () => {
  test("triggers on leading / and returns lowercase query (empty string right after /)", () => {
    expect(slashMenuQuery("/")).toBe("");
    expect(slashMenuQuery("/Co")).toBe("co");
  });

  test("does not trigger on empty, plain text, or non-leading /", () => {
    expect(slashMenuQuery("")).toBeNull();
    expect(slashMenuQuery("a/co")).toBeNull();
    expect(slashMenuQuery("hello")).toBeNull();
  });

  test("closes menu once whitespace or newline appears after token", () => {
    expect(slashMenuQuery("/compact ")).toBeNull();
    expect(slashMenuQuery("/compact keep key points")).toBeNull();
    expect(slashMenuQuery("/com\npact")).toBeNull();
  });
});

describe("filterSlashCommands: prefix before substring, case-insensitive", () => {
  test("empty query returns all in registry order", () => {
    expect(filterSlashCommands(commands, "")).toEqual(commands);
  });

  test("prefix matches rank ahead of substring matches", () => {
    expect(filterSlashCommands(commands, "co").map((c) => c.name)).toEqual(["compact", "copy"]);
    expect(filterSlashCommands(commands, "pact").map((c) => c.name)).toEqual(["compact"]);
    expect(filterSlashCommands(commands, "COPY").map((c) => c.name)).toEqual(["copy"]);
  });

  test("returns empty array when nothing matches", () => {
    expect(filterSlashCommands(commands, "xyz")).toEqual([]);
  });
});

describe("parseSlashCommand: full command matching", () => {
  test("no-arg match: empty argument, tokenLength includes slash", () => {
    expect(parseSlashCommand("/compact", commands)).toEqual({ command: compact, argument: "", tokenLength: 8 });
  });

  test("arg match: trims argument and preserves spaces/newlines", () => {
    expect(parseSlashCommand("/compact  keep API decisions\nand risks", commands)).toEqual({
      command: compact,
      argument: "keep API decisions\nand risks",
      tokenLength: 8,
    });
  });

  test("matches case-insensitively", () => {
    expect(parseSlashCommand("/Compact arg", commands)?.command).toBe(compact);
  });

  test("does not match unregistered commands or extra prefix chars", () => {
    expect(parseSlashCommand("/compactx", commands)).toBeNull();
    expect(parseSlashCommand("/unknown", commands)).toBeNull();
    expect(parseSlashCommand("compact", commands)).toBeNull();
  });

  test("treats no-arg command with argument as plain text; trailing whitespace is ok", () => {
    expect(parseSlashCommand("/copy extra", commands)).toBeNull();
    expect(parseSlashCommand("/copy ", commands)).toEqual({ command: copy, argument: "", tokenLength: 5 });
  });

  test("returns null when available commands list is empty", () => {
    expect(parseSlashCommand("/compact", [])).toBeNull();
  });
});
