// hooks/use-slash-command.ts — Slash command autocomplete menu state machine
//
// Handles menu open/filter/keyboard navigation/completion only; command execution lives in chat-input.
// When open, Enter/Tab completes the selected item instead of sending.

import * as React from "react";

import { filterSlashCommands, slashMenuQuery, type SlashCommandDto } from "~/lib/slash-commands";

export interface UseSlashCommandOptions {
  text: string;
  commands: readonly SlashCommandDto[];
  /** Master enable flag (disabled while generating, editing history, or with attachments). */
  enabled: boolean;
  /** Callback to write completed command text back into the controlled input. */
  onCompleteText: (text: string) => void;
}

export function useSlashCommand({ text, commands, enabled, onCompleteText }: UseSlashCommandOptions) {
  const [selectedIndex, setSelectedIndex] = React.useState(0);
  // Remember dismissed query on Esc so the same prefix stays closed until changed.
  const [dismissedQuery, setDismissedQuery] = React.useState<string | null>(null);

  const query = enabled ? slashMenuQuery(text) : null;
  const matches = React.useMemo(
    () => (query === null ? [] : filterSlashCommands(commands, query)),
    [commands, query],
  );
  const menuOpen = query !== null && matches.length > 0 && dismissedQuery !== query;

  // Reset active index when filtered results change.
  React.useEffect(() => {
    setSelectedIndex(0);
  }, [query, matches.length]);
  React.useEffect(() => {
    if (dismissedQuery !== null && dismissedQuery !== query) setDismissedQuery(null);
  }, [dismissedQuery, query]);

  const pick = React.useCallback(
    (command: SlashCommandDto) => {
      onCompleteText(command.hasArgument ? `/${command.name} ` : `/${command.name}`);
    },
    [onCompleteText],
  );

  /** Keyboard handler for the menu; returns true if event was consumed. */
  const handleMenuKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!menuOpen) return false;
      // Ignore keys (except Escape) during IME composition.
      if (event.nativeEvent.isComposing && event.key !== "Escape") return false;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          setSelectedIndex((index) => (index + 1) % matches.length);
          return true;
        case "ArrowUp":
          event.preventDefault();
          setSelectedIndex((index) => (index - 1 + matches.length) % matches.length);
          return true;
        case "Tab":
        case "Enter": {
          event.preventDefault();
          const command = matches[selectedIndex] ?? matches[0];
          if (command) pick(command);
          return true;
        }
        case "Escape":
          event.preventDefault();
          setDismissedQuery(query);
          return true;
        default:
          return false;
      }
    },
    [matches, menuOpen, pick, query, selectedIndex],
  );

  return { menuOpen, matches, selectedIndex, setSelectedIndex, query: query ?? "", pick, handleMenuKeyDown };
}
