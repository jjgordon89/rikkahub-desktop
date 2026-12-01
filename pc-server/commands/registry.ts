// commands/registry.ts — Slash command system: single source of global definitions + availability matrix
//
// Design:
// - Command definitions are global product assets; every mode/engine sees the same /name.
//   Modes/engines only control enable/disable and implementation binding, not custom commands.
// - This table declares definitions and availability only. Implementation binding lives in the
//   execution path (optional engine adapter capability = native binding; absent = shared fallback,
//   e.g. UI history compaction for /compact) to avoid drift.
// - Availability is resolved server-side via GET /api/commands; the frontend must not decide it.
// - Pure functions with zero orchestrator dependency (avoids circular imports): EngineKind is
//   passed in by the API handler after resolveEngineForConversation.
// - Rule: web-ui must not import this file (not even type-only). Cross-tier DTOs live in
//   foundation/types/commands.ts.

import type { AvailableCommandDto, CommandExecutionTarget } from "../foundation/types/commands";
import type { EngineKind } from "../engines";

export interface CommandDefinition {
  /** Globally unique lowercase English name (/name typed by user, never localized).
   *  Frontend i18n keys: commands.<name>.description / commands.<name>.argument_hint */
  name: string;
  /** Whether arguments are accepted (/name <args>). If false, input with arguments is treated as plain text. */
  hasArgument: boolean;
  executionTarget: CommandExecutionTarget;
  /** Availability matrix (enable/disable per environment; disabled by default).
   *  Allowlist model: new engines registered in ENGINE_REGISTRY have all commands disabled until
   *  explicitly enabled here. Disabled commands are completely invisible to users (not suggested,
   *  highlighted, or intercepted). */
  availability: {
    /** Chat mode (chat engine conversation). */
    chat: boolean;
    /** Workspace mode per engine (open EngineKind enum; any engine can veto any command). */
    workspace: Partial<Record<EngineKind, boolean>>;
  };
}

/** Global command registry: /compact, /plan, /build */
export const COMMAND_REGISTRY: readonly CommandDefinition[] = [
  {
    // /compact [extra instructions] -- compact conversation context.
    name: "compact",
    hasArgument: true,
    executionTarget: "server",
    availability: { chat: true, workspace: { pi: true } },
  },
  {
    // /plan -- switch to Plan Mode.
    name: "plan",
    hasArgument: false,
    executionTarget: "server",
    availability: { chat: true, workspace: { pi: true } },
  },
  {
    // /build -- switch to Build Mode.
    name: "build",
    hasArgument: false,
    executionTarget: "server",
    availability: { chat: true, workspace: { pi: true } },
  },
];

/** Resolve available commands for an environment. engineKind comes from resolveEngine:
 *  "chat" = chat mode; anything else = workspace mode looked up in the matrix (disabled by default). */
export function resolveAvailableCommands(engineKind: EngineKind): AvailableCommandDto[] {
  return COMMAND_REGISTRY.filter((command) => {
    if (engineKind === "chat") return command.availability.chat;
    return command.availability.workspace[engineKind] ?? false;
  }).map(({ name, hasArgument, executionTarget }) => ({ name, hasArgument, executionTarget }));
}
