import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

import { useAppStore } from "~/stores/app-store";

// tailwind-merge only knows Tailwind's built-in scale, not custom @theme tokens in app.css.
// Register custom font-size tokens here so classes like `text-compact` aren't mistaken for text colors
// and stripped when combined with a color class. Colors and standard radius/font keys need no registration.
// Locked by app/tests/cn-theme-scale.test.ts.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["micro", "mini", "compact"],
      shadow: ["card", "elevated", "float", "strong"],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function serverNow(): number {
  return Date.now() + useAppStore.getState().clockOffset;
}

export function extractThinkingTitle(text: string): string | null {
  const lines = text.split(/\r?\n/);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;

    const match = line.match(/^\*\*(.+?)\*\*$/);
    const title = match?.[1]?.trim();
    if (title) {
      return title;
    }
  }

  return null;
}
