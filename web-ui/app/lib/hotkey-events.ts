/**
 * Hotkey event bus.
 *
 * Dispatches context-dependent actions (new/switch/rename/search) via window CustomEvent
 * for mounted components to handle. openSettings, openImageGeneration, and zoomInOut are
 * handled directly in useHotkeys.
 */
import type { KeybindingAction } from "~/types/settings";

/** Actions dispatched through the event bus. */
export type HotkeyBusAction = Extract<
  KeybindingAction,
  "newConversation" | "prevConversation" | "nextConversation" | "renameConversation" | "searchConversations"
>;

const HOTKEY_EVENT_PREFIX = "rikkahub:hotkey:";

export function emitHotkeyAction(action: HotkeyBusAction): void {
  window.dispatchEvent(new CustomEvent(HOTKEY_EVENT_PREFIX + action));
}

/** Subscribe to a hotkey action; returns an unsubscribe function. */
export function onHotkeyAction(action: HotkeyBusAction, handler: () => void): () => void {
  const listener = () => handler();
  window.addEventListener(HOTKEY_EVENT_PREFIX + action, listener);
  return () => window.removeEventListener(HOTKEY_EVENT_PREFIX + action, listener);
}

/**
 * Pause flag set to true while recording a shortcut in settings so keystrokes are not
 * intercepted by existing bindings.
 */
let hotkeysPaused = false;
export function setHotkeysPaused(paused: boolean): void {
  hotkeysPaused = paused;
}
export function areHotkeysPaused(): boolean {
  return hotkeysPaused;
}
