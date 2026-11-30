// components/sidebar-brand.tsx — Shared sidebar brand row (main, settings, image gen).
// Renders Logo + "RikkaHub" as a window drag region (double-click to maximize).

import { cn } from "~/lib/utils";
import Logo from "~/components/logo";
import { windowDragRegionProps } from "~/components/window-controls";

export function SidebarBrandRow({ className }: { className?: string }) {
  // data-titlebar-chrome: hidden via body:has([data-settings-overlay]) when settings modal is open,
  // replaced by the crisp z-[90] titlebar clone (see app.css).
  return (
    <div data-titlebar-chrome="" className={cn("flex h-7 items-center", className)} {...windowDragRegionProps()}>
      <div className="flex min-w-0 items-center gap-2">
        <Logo className="size-5 shrink-0 text-primary" />
        <span className="truncate text-sm font-semibold text-[var(--ds-text-primary)]">RikkaHub</span>
      </div>
    </div>
  );
}
