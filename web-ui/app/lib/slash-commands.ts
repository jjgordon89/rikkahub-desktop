// lib/slash-commands.ts — pure frontend slash-command parsing (trigger/filter/match)
//
// Rules:
// - Only a leading "/" triggers; unregistered or disabled /xxx is sent as plain text.
//   Available list comes from GET /api/commands (server-authoritative).
// - Full match (shared by highlighting and interception): /name or /name <args> (case-insensitive);
//   no-arg commands with args are treated as plain text.
// Pure functions; unit tests in app/tests/slash-commands.test.ts.

import type { AvailableCommandDto } from "@server/foundation/types/commands";

/** Frontend command shape matching server available-commands entry. */
export type SlashCommandDto = AvailableCommandDto;

/** Menu trigger check: returns lowercase filter query (empty string right after "/") while typing
 *  command name with no whitespace; returns null once whitespace enters args (closes menu). */

export function slashMenuQuery(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const token = text.slice(1);
  if (/\s/.test(token)) return null;
  return token.toLowerCase();
}

/** Filter commands: prefix matches first (preserving registry order), then substring; case-insensitive.
 *  Empty query returns all. */
export function filterSlashCommands(commands: readonly SlashCommandDto[], query: string): SlashCommandDto[] {
  const q = query.toLowerCase();
  if (!q) return [...commands];
  const prefixed: SlashCommandDto[] = [];
  const included: SlashCommandDto[] = [];
  for (const command of commands) {
    const name = command.name.toLowerCase();
    if (name.startsWith(q)) prefixed.push(command);
    else if (name.includes(q)) included.push(command);
  }
  return [...prefixed, ...included];
}

export interface ParsedSlashCommand {
  command: SlashCommandDto;
  /** Trimmed argument text after command name (empty string if none). */
  argument: string;
  /** Length of command token in source text (including leading slash), for highlight overlay. */
  tokenLength: number;
}

/** Match full command (shared by interception and highlighting); returns null for plain text. */
export function parseSlashCommand(
  text: string,
  commands: readonly SlashCommandDto[],
): ParsedSlashCommand | null {
  const match = /^\/(\S+)(?:\s([\s\S]*))?$/.exec(text);
  if (!match) return null;
  const typedName = match[1]!;
  const command = commands.find((c) => c.name === typedName.toLowerCase());
  if (!command) return null;
  const argument = (match[2] ?? "").trim();
  if (argument && !command.hasArgument) return null;
  return { command, argument, tokenLength: 1 + typedName.length };
}
