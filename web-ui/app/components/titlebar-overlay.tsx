// Fixed titlebar overlay rendered above the settings modal backdrop (z-[90] > z-50).
// Mirrors SidebarBrandRow and WindowControlsBar so they stay crisp and interactive.
//
// Real titlebar chrome is hidden via visibility:hidden in app.css while modal is open
// so backdrop-filter does not create a blur halo behind the crisp overlay.
//
// Explicit z-[90] keeps the overlay reliably above Radix Overlay (z-50).
//
// Shell stays pointer-events:none, enabling hit-testing only on drag region and controls (see app.css).
import * as React from "react";

import { SidebarBrandRow } from "~/components/sidebar-brand";
import { WindowControlsBar, titlebarOverlayDragRegionProps } from "~/components/window-controls";
import { useSettingsDialogStore } from "~/stores/settings-dialog-store";

export function TitleBarOverlay() {
  const open = useSettingsDialogStore((state) => state.open);
  if (!open) return null;

  return (
    <div
      data-titlebar-overlay=""
      className="pointer-events-none invisible fixed inset-x-0 top-0 h-[var(--app-band-h)] z-[90]"
    >
      {/* Matches main titlebar coordinates in conversations.tsx using shared SidebarBrandRow / WindowControlsBar */}
      <div
        className="pointer-events-auto flex h-full items-start"
        {...titlebarOverlayDragRegionProps()}
      >
        <SidebarBrandRow className="ml-4 mt-1" />
        <WindowControlsBar className="ml-auto mt-1.5 mr-2" alwaysVisible />
      </div>
    </div>
  );
}
