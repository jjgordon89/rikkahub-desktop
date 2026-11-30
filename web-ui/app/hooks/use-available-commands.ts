// hooks/use-available-commands.ts — Fetch available slash commands
//
// Availability is determined by the server (GET /api/commands); refetches on conversation change and falls back to empty list on error.

import * as React from "react";

import type { SlashCommandDto } from "~/lib/slash-commands";
import api from "~/services/api";

const DEFAULT_COMMANDS: SlashCommandDto[] = [
  { name: "plan", hasArgument: false, executionTarget: "server" },
  { name: "build", hasArgument: false, executionTarget: "server" },
  { name: "compact", hasArgument: true, executionTarget: "server" },
];

export function useAvailableCommands(conversationId: string | null): SlashCommandDto[] {
  const [commands, setCommands] = React.useState<SlashCommandDto[]>(DEFAULT_COMMANDS);

  React.useEffect(() => {
    if (!conversationId) {
      setCommands(DEFAULT_COMMANDS);
      return;
    }
    let cancelled = false;
    api
      .get<{ commands?: SlashCommandDto[] }>(`commands?conversationId=${encodeURIComponent(conversationId)}`)
      .then((result) => {
        if (!cancelled) setCommands(result.commands && result.commands.length > 0 ? result.commands : DEFAULT_COMMANDS);
      })
      .catch(() => {
        if (!cancelled) setCommands(DEFAULT_COMMANDS);
      });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  return commands;
}
