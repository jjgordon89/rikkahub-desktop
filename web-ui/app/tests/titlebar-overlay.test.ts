// titlebar-overlay.test.ts — structural lock for the settings modal titlebar overlay.
// jsdom does not evaluate Tailwind/stacking, so we assert source structure directly.
//
// Invariants (see titlebar-overlay.tsx and app.css header comments):
//   1. When modal opens, the real titlebar blurs with the backdrop; the overlay replicates sharp chrome above it.

//   2. The overlay shell is click-through (pointer-events: none); only drag region and buttons are interactive.
//   3. Overlay reuses shared SidebarBrandRow / WindowControlsBar rather than duplicating them.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const ROOT = join(import.meta.dir, ".."); // app/
const OVERLAY = readFileSync(join(ROOT, "components", "titlebar-overlay.tsx"), "utf8");
const DIALOG = readFileSync(join(ROOT, "components", "settings", "settings-dialog.tsx"), "utf8");
const WINDOW_CONTROLS = readFileSync(join(ROOT, "components", "window-controls.tsx"), "utf8");
const SIDEBAR_BRAND = readFileSync(join(ROOT, "components", "sidebar-brand.tsx"), "utf8");
const ROOT_TSX = readFileSync(join(ROOT, "root.tsx"), "utf8");
const CSS = readFileSync(join(ROOT, "app.css"), "utf8");

describe("settings modal titlebar overlay", () => {
  test("backdrop covers full screen so real titlebar blurs", () => {
    // Old topbar exemption offset overlay below --app-band-h; overlay approach covers the titlebar.
    expect(DIALOG).not.toContain('style: { top: "var(--app-band-h)" }');
    expect(DIALOG).not.toContain("measureAppBandHeight");
    // data-settings-overlay attribute is kept for identification in app.css.
    expect(DIALOG).toContain('"data-settings-overlay": true');
  });

  test("overlay is mounted in root after SettingsDialog", () => {
    const idxSettings = ROOT_TSX.indexOf("<SettingsDialog />");
    const idxOverlay = ROOT_TSX.indexOf("<TitleBarOverlay />");
    expect(idxSettings, "root.tsx must mount SettingsDialog").toBeGreaterThan(-1);
    expect(idxOverlay, "root.tsx must mount TitleBarOverlay").toBeGreaterThan(-1);
    expect(idxOverlay, "TitleBarOverlay must mount after SettingsDialog").toBeGreaterThan(idxSettings);
  });

  test("overlay has explicit high z-index and click-through shell", () => {
    // Radix Overlay/Content is z-50; overlay must sit above it.
    
    expect(OVERLAY).toMatch(/z-\[\d{2,}\]/);
    // Overlay shell is pointer-events: none; children opt in via visibility.
    
    expect(OVERLAY).toContain("pointer-events-none");
    expect(OVERLAY).toContain("invisible");
  });

  test("drag region shell inside overlay explicitly restores pointer-events-auto", () => {
    // Overlay shell is invisible + pointer-events-none; drag wrapper must set pointer-events-auto.
    
    expect(OVERLAY).toContain("pointer-events-auto");
  });

  test("overlay reuses shared brand/window-controls components", () => {
    // Overlay must import shared components instead of inlining duplicates.
    expect(OVERLAY).toContain('from "~/components/sidebar-brand"');
    expect(OVERLAY).toContain('from "~/components/window-controls"');
    expect(OVERLAY).toContain("<SidebarBrandRow");
    expect(OVERLAY).toContain("<WindowControlsBar");
    // Container stays invisible so only explicit children receive pointer events.
    
    expect(OVERLAY).toContain("invisible");
  });

  test("overlay coordinates match main titlebar verbatim", () => {
    // Match conversations.tsx titlebar positioning: brand ml-4 mt-1, controls ml-auto mt-1.5 mr-2.
    
    
    expect(OVERLAY).toContain('className="ml-4 mt-1"');
    expect(OVERLAY).toContain('className="ml-auto mt-1.5 mr-2"');
    // Outer container uses items-start (not items-center) to match vertical alignment.
    
    expect(OVERLAY).toContain("items-start");
    expect(OVERLAY).not.toContain("items-center");
  });

  test("overlay drag region derives from windowDragRegionProps", () => {
    expect(WINDOW_CONTROLS).toContain("titlebarOverlayDragRegionProps");
    // Spread windowDragRegionProps instead of duplicating startDragging logic.
    expect(WINDOW_CONTROLS).toContain("...windowDragRegionProps()");
  });

  test("CSS makes overlay drag region and buttons visible and interactive", () => {
    // Restore visibility on interactive elements inside the invisible overlay shell.
    expect(CSS).toContain("[data-titlebar-overlay] [data-tauri-drag-region]");
    expect(CSS).toContain('[data-titlebar-overlay] :is(button, a, [role="button"])');
    // Old body:has() topbar exemption rule must be removed.
    expect(CSS).not.toContain("body:has([data-settings-overlay]) [data-app-titlebar]");
  });

  test("hides real titlebar chrome when modal opens while exempting overlay copy", () => {
    // Hide real chrome under modal backdrop to avoid blurred halo behind the sharp overlay copy.
    
    
    // 1. Both shared component roots carry the chrome marker.
    expect(SIDEBAR_BRAND).toContain('data-titlebar-chrome=""');
    expect(WINDOW_CONTROLS).toContain('data-titlebar-chrome=""');
    // 2. Hide all chrome when modal is open.
    const hideBlock =
      /body:has\(\[data-settings-overlay\]\)\s+\[data-titlebar-chrome\]\s*\{([^}]*)\}/.exec(CSS);
    expect(hideBlock, "CSS must have rule hiding real chrome").not.toBeNull();
    expect(hideBlock![1]).toContain("visibility: hidden");
    // 3. Exempt chrome copies inside the overlay.
    const exemptBlock =
      /body:has\(\[data-settings-overlay\]\)\s+\[data-titlebar-overlay\]\s+\[data-titlebar-chrome\]\s*\{([^}]*)\}/.exec(
        CSS,
      );
    expect(exemptBlock, "CSS must have rule exempting overlay chrome").not.toBeNull();
    expect(exemptBlock![1]).toContain("visibility: visible");
    // 4. Overlay shell itself does not carry the chrome attribute.
    //    Match JSX attribute form only, ignoring header comments.
    expect(OVERLAY).not.toContain('data-titlebar-chrome=""');
    expect(OVERLAY).not.toContain("data-titlebar-chrome=");
  });

  test("overlay drag region shell has transparent background", () => {
    // Drag region shell must not set a background color (avoids gray halo over backdrop).
    
    
    expect(OVERLAY).not.toMatch(/\[data-tauri-drag-region\][^}]*bg-/);
    expect(OVERLAY).not.toContain("bg-");
    // No background declaration in the drag region shell CSS block.
    const shellBlock = /\[data-titlebar-overlay\]\s*\[data-tauri-drag-region\]\s*\{([^}]*)\}/.exec(CSS);
    expect(shellBlock, "overlay must enable drag region shell visibility").not.toBeNull();
    expect(shellBlock![1]).toContain("visibility: visible");
    expect(shellBlock![1]).not.toContain("background");
  });

  test("WindowControlsBar supports alwaysVisible for overlay", () => {
    // alwaysVisible renders window controls even outside the desktop shell (no-op clicks in browser).
    expect(WINDOW_CONTROLS).toContain("alwaysVisible");
  });
});
