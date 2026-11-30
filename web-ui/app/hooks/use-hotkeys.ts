/**
 * Global hotkeys hook mounted at root.
 *
 * Matches keydown against bindings to trigger actions, and Ctrl+wheel for font-size zoom.
 * - openSettings: toggles settings modal on desktop, navigates to /settings on narrow viewports.
 * - openImageGeneration: navigates directly.
 * - zoomInOut: POSTs settings/display directly.
 * - Context-dependent actions (new/switch/rename/search): dispatched via the hotkey event bus.
 *
 * Uses capture phase for keydown and passive:false for wheel to override WebView2 default zoom.
 */
import * as React from "react";
import { useNavigate } from "react-router";

import { isDesktopViewport } from "~/hooks/use-mobile";
import { areHotkeysPaused, emitHotkeyAction, type HotkeyBusAction } from "~/lib/hotkey-events";
import { DEFAULT_KEYBINDINGS, eventToTokens, hasModifier, isTextInputFocused, tokensEqual } from "~/lib/hotkeys";
import api from "~/services/api";
import { useSettingsStore } from "~/stores";
import {
  closeSettingsDialog,
  toggleSettingsDialog,
  useSettingsDialogStore,
} from "~/stores/settings-dialog-store";
import type { KeybindingAction, KeybindingEntry } from "~/types/settings";

const FONT_MIN = 0.85;
// Allow up to 180% zoom for 4K displays (matches the settings slider clamp).
const FONT_MAX = 1.8;
const FONT_STEP = 0.01;

/** Actions dispatched over the event bus (handled by mounted components). */
const BUS_ACTIONS = new Set<KeybindingAction>([
  "newConversation",
  "prevConversation",
  "nextConversation",
  "renameConversation",
  "searchConversations",
]);

export function useHotkeys(): void {
  const navigate = useNavigate();
  const keybindings = useSettingsStore((s) => s.settings?.keybindings);

  // Keep latest values in refs to avoid re-registering listeners on every settings update.
  const keybindingsRef = React.useRef(keybindings);
  keybindingsRef.current = keybindings;
  const navigateRef = React.useRef(navigate);
  navigateRef.current = navigate;

  // Merge default and user bindings to compute effective binding per action.
  const resolveBindings = React.useCallback(() => {
    const user = keybindingsRef.current ?? {};
    const merged: Partial<Record<KeybindingAction, KeybindingEntry>> = {};
    for (const action of Object.keys(DEFAULT_KEYBINDINGS) as KeybindingAction[]) {
      merged[action] = user[action] ?? DEFAULT_KEYBINDINGS[action];
    }
    return merged;
  }, []);

  // Font zoom: step uiFontSize, clamp to slider range, store 1.00 as null.
  const adjustFontScale = React.useCallback((direction: 1 | -1) => {
    const display = useSettingsStore.getState().settings?.displaySetting;
    const current = typeof display?.uiFontSize === "number" ? display.uiFontSize : 1;
    let next = current + direction * FONT_STEP;
    next = Math.min(FONT_MAX, Math.max(FONT_MIN, next));
    next = Math.round(next * 100) / 100;
    const normalized = Math.abs(next - 1) < 0.001 ? null : next;
    void api.post("settings/display", { uiFontSize: normalized }).catch(() => {
      // Ignore errors; SSE will reconcile state.
    });
  }, []);

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (areHotkeysPaused()) return; // Paused while recording a shortcut in settings
      if (event.isComposing || event.key === "Process") return;
      const tokens = eventToTokens(event);
      if (tokens.length === 0) return;

      const bindings = resolveBindings();
      let matched: KeybindingAction | null = null;
      for (const action of Object.keys(bindings) as KeybindingAction[]) {
        const entry = bindings[action];
        if (!entry?.enabled || !entry.keys || entry.keys.length === 0) continue;
        if (tokensEqual(entry.keys, tokens)) {
          matched = action;
          break;
        }
      }
      if (!matched) return;

      // While an input is focused, require a modifier key so single keys like F2 don't interrupt typing.
      if (isTextInputFocused() && !hasModifier(tokens)) return;
      // Suppress main-UI conversation actions while the settings modal is open.
      if (BUS_ACTIONS.has(matched) && useSettingsDialogStore.getState().open) return;

      event.preventDefault();
      if (BUS_ACTIONS.has(matched)) {
        emitHotkeyAction(matched as HotkeyBusAction);
      } else if (matched === "openSettings") {
        // Toggle settings modal on desktop; navigate to full page on narrow viewports.
        if (isDesktopViewport()) toggleSettingsDialog();
        else navigateRef.current("/settings");
      } else if (matched === "openImageGeneration") {
        closeSettingsDialog();
        navigateRef.current("/images");
      }
      // zoomInOut has no key binding; handled in onWheel.
    };

    const onWheel = (event: WheelEvent) => {
      if (areHotkeysPaused()) return;
      if (!event.ctrlKey) return;
      const bindings = resolveBindings();
      if (!bindings.zoomInOut?.enabled) return;
      event.preventDefault();
      adjustFontScale(event.deltaY < 0 ? 1 : -1);
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("wheel", onWheel);
    };
  }, [resolveBindings, adjustFontScale]);
}
