/**
 * Core in-app hotkey utilities (pure logic, no React, no side effects).
 *
 * Token representation: a binding is a string array with modifiers first (Ctrl -> Alt -> Shift -> Meta)
 * and primary key last, e.g. ["Ctrl","N"], ["Alt","Up"], ["F2"], ["Ctrl",","], ["Ctrl","Shift","F"].
 *
 * Uses KeyboardEvent flags for modifiers and event.code for primary keys (so Shift doesn't alter symbols).
 * DEFAULT_KEYBINDINGS must stay in sync with backend defaultSettings().keybindings.
 */
import type { KeybindingAction, KeybindingEntry } from "~/types/settings";

/** Canonical modifier order so tokensEqual can compare element-by-element. */
export const MODIFIER_ORDER = ["Ctrl", "Alt", "Shift", "Meta"] as const;
const MODIFIER_SET = new Set<string>(MODIFIER_ORDER);

/** Standalone modifier key codes (ignored when pressed alone). */
const MODIFIER_CODES = new Set([
  "ControlLeft", "ControlRight", "ShiftLeft", "ShiftRight",
  "AltLeft", "AltRight", "MetaLeft", "MetaRight",
]);

/** event.code -> symbol token (uses code rather than key to avoid Shift interference). */
const SYMBOL_CODE_MAP: Record<string, string> = {
  Comma: ",", Period: ".", Slash: "/", Semicolon: ";",
  Quote: "'", BracketLeft: "[", BracketRight: "]",
  Backslash: "\\", Minus: "-", Equal: "=", Backquote: "`",
};

/** event.code -> special key token. */
const SPECIAL_CODE_MAP: Record<string, string> = {
  Space: "Space", Enter: "Enter", Escape: "Escape", Tab: "Tab",
  Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
};

/** Default keybindings (must stay in sync with backend defaultSettings().keybindings). */
export const DEFAULT_KEYBINDINGS: Record<KeybindingAction, KeybindingEntry> = {
  newConversation: { keys: ["Ctrl", "N"], enabled: true },
  prevConversation: { keys: ["Alt", "Up"], enabled: true },
  nextConversation: { keys: ["Alt", "Down"], enabled: true },
  renameConversation: { keys: ["F2"], enabled: true },
  searchConversations: { keys: ["Ctrl", "Shift", "F"], enabled: true },
  openSettings: { keys: ["Ctrl", ","], enabled: true },
  openImageGeneration: { keys: ["Ctrl", "I"], enabled: true },
  // Wheel zoom: fixed Ctrl+Wheel, cannot be recorded, only toggled via enabled.
  zoomInOut: { enabled: true },
};

/** Display order in settings. */
export const KEYBINDING_ORDER: KeybindingAction[] = [
  "newConversation",
  "prevConversation",
  "nextConversation",
  "renameConversation",
  "searchConversations",
  "openSettings",
  "openImageGeneration",
  "zoomInOut",
];

/** Extract primary key token from KeyboardEvent; returns undefined for bare modifiers or unbindable keys. */
export function codeToToken(code: string): string | undefined {
  const letter = code.match(/^Key([A-Z])$/);
  if (letter) return letter[1];
  const digit = code.match(/^(?:Digit|Numpad)(\d)$/);
  if (digit) return digit[1];
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  switch (code) {
    case "ArrowUp": return "Up";
    case "ArrowDown": return "Down";
    case "ArrowLeft": return "Left";
    case "ArrowRight": return "Right";
  }
  if (SYMBOL_CODE_MAP[code]) return SYMBOL_CODE_MAP[code];
  if (SPECIAL_CODE_MAP[code]) return SPECIAL_CODE_MAP[code];
  return undefined;
}

/** Build full token array (ordered modifiers + primary key) from KeyboardEvent; empty for bare modifiers. */
export function eventToTokens(event: KeyboardEvent): string[] {
  if (MODIFIER_CODES.has(event.code)) return [];
  const tokens: string[] = [];
  if (event.ctrlKey) tokens.push("Ctrl");
  if (event.altKey) tokens.push("Alt");
  if (event.shiftKey) tokens.push("Shift");
  if (event.metaKey) tokens.push("Meta");
  const main = codeToToken(event.code);
  if (main) tokens.push(main);
  return tokens;
}

/** Normalize token array: ordered modifiers first, primary key last, deduplicated. */
export function normalizeTokens(tokens: string[]): string[] {
  const modifiers = MODIFIER_ORDER.filter((m) => tokens.includes(m));
  const seen = new Set<string>(modifiers);
  const mains: string[] = [];
  for (const t of tokens) {
    if (!MODIFIER_SET.has(t) && !seen.has(t)) {
      seen.add(t);
      mains.push(t);
    }
  }
  return [...modifiers, ...mains];
}

/** Check whether two token arrays are equivalent after normalization. */
export function tokensEqual(a: string[], b: string[]): boolean {
  const na = normalizeTokens(a);
  const nb = normalizeTokens(b);
  return na.length === nb.length && na.every((t, i) => t === nb[i]);
}

/** Valid binding: unique tokens, either at least one modifier + primary key, or a single F1-F12 key. */
export function isValidBinding(tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  if (new Set(tokens).size !== tokens.length) return false;
  const hasModifier = tokens.some((t) => MODIFIER_SET.has(t));
  const hasMain = tokens.some((t) => !MODIFIER_SET.has(t));
  const isSingleFunctionKey = tokens.length === 1 && /^F\d{1,2}$/.test(tokens[0]);
  return (hasModifier && hasMain) || isSingleFunctionKey;
}

/** Platform detection: macOS uses symbols without '+', other platforms use text names with '+'. */
export const IS_MAC_PLATFORM: boolean = (() => {
  const uaData = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const platform = (uaData?.platform ?? navigator.platform ?? "").toLowerCase();
  return platform.includes("mac");
})();

/** Display label for a single token (symbols on macOS, text names elsewhere). */
export function formatToken(token: string): string {
  switch (token) {
    case "Ctrl": return IS_MAC_PLATFORM ? "⌃" : "Ctrl";
    case "Alt": return IS_MAC_PLATFORM ? "⌥" : "Alt";
    case "Shift": return IS_MAC_PLATFORM ? "⇧" : "Shift";
    case "Meta": return IS_MAC_PLATFORM ? "⌘" : "Win";
    case "Up": return "↑";
    case "Down": return "↓";
    case "Left": return "←";
    case "Right": return "→";
    case "Enter": return IS_MAC_PLATFORM ? "return" : "↵";
    case "Backspace": return IS_MAC_PLATFORM ? "delete" : "⌫";
    case "Delete": return IS_MAC_PLATFORM ? "delete" : "Del";
    case "Escape": return IS_MAC_PLATFORM ? "esc" : "Esc";
    case "Tab": return "⇥";
    case "Space": return IS_MAC_PLATFORM ? "␣" : "Space";
    default: return token;
  }
}

/** Separator between key tokens (empty on macOS, '+' elsewhere). */
export const TOKEN_JOINER = IS_MAC_PLATFORM ? "" : "+";

/** Format full binding for display (e.g. "Ctrl+N", "F2"; on macOS "⌘,", "⌥↑"). */
export function formatBinding(tokens: string[] | undefined): string {
  if (!tokens || tokens.length === 0) return "";
  return normalizeTokens(tokens).map(formatToken).join(TOKEN_JOINER);
}

/**
 * Check if tokens conflict with another enabled binding. Returns the conflicting action or null.
 * Skips zoomInOut (which has no keys).
 */
export function findConflict(
  action: KeybindingAction,
  tokens: string[],
  all: Partial<Record<KeybindingAction, KeybindingEntry>>,
): KeybindingAction | null {
  if (tokens.length === 0) return null;
  for (const otherAction of KEYBINDING_ORDER) {
    if (otherAction === action) continue;
    const entry = all[otherAction];
    if (!entry?.enabled || !entry.keys || entry.keys.length === 0) continue;
    if (tokensEqual(entry.keys, tokens)) return otherAction;
  }
  return null;
}

/** Whether focus is inside a text input element (determines if single-key shortcuts like F2 fire). */
export function isTextInputFocused(): boolean {
  const el = document.activeElement;
  if (!el) return false;
  const tag = (el as HTMLElement).tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if ((el as HTMLElement).isContentEditable) return true;
  return false;
}

/** Whether a binding includes any modifier key (Ctrl/Alt/Shift/Meta). */
export function hasModifier(tokens: string[]): boolean {
  return tokens.some((t) => MODIFIER_SET.has(t));
}
