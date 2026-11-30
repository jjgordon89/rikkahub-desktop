// input/slash-command-menu.tsx — Slash command suggestion popover + textarea highlight backdrop.
// Popover anchors above the input card; keyboard nav is handled by use-slash-command.
// Highlighting uses a mirrored backdrop div sharing TEXTAREA_METRICS with the textarea
// (making textarea text transparent while keeping the caret) and coloring the command token with --command.

import * as React from "react";

import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";
import type { SlashCommandDto } from "~/lib/slash-commands";

/** Shared text metrics classes used by both Textarea and the highlight backdrop to prevent glyph drift. */
export const TEXTAREA_METRICS = "w-full p-2 text-sm md:text-compact";

export interface SlashCommandMenuProps {
  /** ID referenced by textarea's aria-controls. */
  id: string;
  commands: readonly SlashCommandDto[];
  selectedIndex: number;
  /** Current lowercase filter query for bolding matched substrings. */
  query: string;
  onHover: (index: number) => void;
  onPick: (command: SlashCommandDto) => void;
}

/** Renders command name with matched segment bolded (prefix first, then first substring). */
function CommandName({ name, query }: { name: string; query: string }) {
  const start = query ? name.toLowerCase().indexOf(query) : -1;
  if (start < 0) return <span className="font-medium">/{name}</span>;
  const end = start + query.length;
  return (
    <span className="font-medium">
      /{name.slice(0, start)}
      <span className="font-semibold text-[var(--command)]">{name.slice(start, end)}</span>
      {name.slice(end)}
    </span>
  );
}

export function SlashCommandMenu({ id, commands, selectedIndex, query, onHover, onPick }: SlashCommandMenuProps) {
  const { t } = useTranslation("input");
  if (commands.length === 0) return null;
  return (
    <div
      id={id}
      role="listbox"
      aria-label={t("commands.menu_label")}
      className="absolute bottom-full left-0 z-20 mb-2 w-full max-w-[360px] overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95"
    >
      <div className="max-h-[240px] overflow-y-auto p-1">
        {commands.map((command, index) => {
          const active = index === selectedIndex;
          return (
            <button
              key={command.name}
              id={`${id}-option-${command.name}`}
              role="option"
              aria-selected={active}
              type="button"
              className={cn(
                "flex w-full flex-col gap-0.5 rounded-sm px-2 py-1.5 text-left text-sm outline-none",
                active && "bg-accent text-accent-foreground",
              )}
              onMouseEnter={() => onHover(index)}
              // Use onMouseDown to complete before textarea blurs, preventing focus flicker.
              onMouseDown={(event) => {
                event.preventDefault();
                onPick(command);
              }}
            >
              <span className="flex items-baseline gap-2">
                <CommandName name={command.name} query={query} />
                {command.hasArgument ? (
                  <span className="truncate text-xs text-muted-foreground">
                    {t(`commands.${command.name}.argument_hint`, { defaultValue: "" })}
                  </span>
                ) : null}
              </span>
              <span className="text-xs text-muted-foreground">
                {t(`commands.${command.name}.description`, { defaultValue: "" })}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface CommandHighlightOverlayProps {
  text: string;
  /** Command token length including leading slash (from parseSlashCommand). */
  tokenLength: number;
}

/** Highlight backdrop covering the textarea wrapper with identical metrics, coloring the command
 *  segment with --command. Mounted by chat-input when a command matches outside IME composition. */
export const CommandHighlightOverlay = React.forwardRef<HTMLDivElement, CommandHighlightOverlayProps>(
  function CommandHighlightOverlay({ text, tokenLength }, ref) {
    return (
      <div
        ref={ref}
        aria-hidden
        className={cn(
          TEXTAREA_METRICS,
          "pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-[var(--ds-text-primary)]",
        )}
      >
        <span className="text-[var(--command)]">{text.slice(0, tokenLength)}</span>
        {text.slice(tokenLength)}
      </div>
    );
  },
);
