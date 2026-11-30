import * as React from "react"

import { cn } from "~/lib/utils"

/** Keycap for keyboard shortcuts (e.g. ⌘, next to settings title, shortcut combos).
 *  Uses subtle on-surface fill + radius-sm and --font-sans (Inter). */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center rounded-[var(--ds-radius-sm)] bg-[var(--ds-on-surface)] px-1 font-sans text-mini leading-none text-[var(--ds-text-secondary)]",
        className
      )}
      {...props}
    />
  )
}

export { Kbd }
