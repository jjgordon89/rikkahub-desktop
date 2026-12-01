// foundation/types/commands.ts — Slash command DTO contract (leaf module, type-only for web-ui)
// Command definitions live in commands/registry.ts; this file holds only frontend-visible DTO types.

/** Command execution target: server = REST API call; client = frontend-only action. */
export type CommandExecutionTarget = "server" | "client";

/** Available command entry returned by GET /api/commands. */
export interface AvailableCommandDto {
  /** Globally unique lowercase command name (e.g. /name, untranslated).
   *  Frontend i18n keys: commands.<name>.description / commands.<name>.argument_hint */
  name: string;
  /** Whether the command accepts arguments (/name <arg>). If false, arguments are treated as plain text. */
  hasArgument: boolean;
  executionTarget: CommandExecutionTarget;
}
