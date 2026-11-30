// drag-reorder-projection.test.ts — structural guard for the projection-based drag-reorder architecture.
// jsdom does not evaluate Tailwind/layout, so this locks key source invariants directly:
//   1. No insertBefore/appendChild during drag (only in finish on drop).
//   2. Dragged row offset is pure pointer delta (clientY - startY), with no slot correction.
//   3. Sibling displacement uses projectShifts (+/-step) projection, never two-step FLIP.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const SOURCE = readFileSync(
  join(import.meta.dir, "..", "components", "settings", "drag-reorder.ts"),
  "utf8",
);

/**
 * Extract a function body (top-level function or nested const arrow) by brace matching,
 * skipping braces inside strings and comments.
 */
function bodyOf(decl: RegExp): string {
  const hit = decl.exec(SOURCE);
  expect(hit, `declaration not found: ${decl.source}`).not.toBeNull();
  let i = hit!.index + hit![0].length;
  while (SOURCE[i] !== "{") i++;
  const end = matchBracket(SOURCE, i, "{", "}");
  return SOURCE.slice(hit!.index, end + 1);
}

/** Match open delimiter to its closing counterpart, skipping strings and comments. */
function matchBracket(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

describe("drag-reorder projection architecture", () => {
  test("drag path (dragMove/projectShifts/dropSlotAt/autoScrollTick) does zero DOM reordering", () => {
    // Live insertBefore caused the dragged row to jump under the pointer.
    for (const fn of [
      "dropSlotAt",
      "projectShifts",
      "dragMove",
      "autoScrollTick",
    ] as const) {
      const body = bodyOf(new RegExp(`function ${fn}\\s*\\(`));
      expect(body, `${fn} must not reorder DOM`).not.toContain("insertBefore");
      expect(body, `${fn} must not move nodes`).not.toContain("appendChild");
    }
  });

  test("DOM reordering happens only in finish when position actually changed", () => {
    const finish = bodyOf(/const finish = /);
    expect(finish).toContain("insertBefore");
    // Guard: only move DOM when index changed.
    expect(finish).toContain("toIndex !== s.from");
  });

  test("dragged row tracks pointer directly via CSS translate (clientY - startY)", () => {
    const move = bodyOf(/function dragMove\s*\([^)]*\)/);
    expect(move).toContain("clientY - s.startY");
    // Use compositor-level CSS `translate` so it does not fight row-root `transform` transitions.
    expect(move).toContain(".translate =");
    const writes = move.match(/translate\s*=\s*`0 \$\{[^}]+\}px`/g) ?? [];
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((w) => w.includes("pointerShift"))).toBe(true);
    expect(move).not.toContain("style.transform = `translateY(");
  });

  test("drop slot uses center-to-center model (floor with H/2, not step/2)", () => {
    // Center-to-center threshold uses H/2 (row height without gap) so error does not accumulate across rows:
    // floor((pointerShift + H/2) / step).
    const drop = bodyOf(/function dropSlotAt\s*\([^)]*\)/);
    expect(drop).toContain("pointerShift");
    expect(drop).toContain("s.from");
    expect(drop).toContain("Math.floor");
    // Threshold must be half the actual row height (H/2), not step/2.
    expect(drop).toContain("H / 2");
    expect(drop).not.toContain("step / 2");
    // Reverting to slot-grid y < slotTop + step/2 reintroduces cumulative early-swap drift.
    expect(drop).not.toContain("slotTop");
    const move = bodyOf(/function dragMove\s*\([^)]*\)/);
    expect(move).toContain("dropSlotAt(s, pointerShift)");
  });

  test("sibling displacement uses +/-step projection, not two-step FLIP", () => {
    const shifts = bodyOf(/function projectShifts\s*\([^)]*\)/);
    expect(shifts).toContain("-step");
    // Inline transition:"none" + forced reflow indicates regression to FLIP.
    expect(SOURCE).not.toContain('style.transition = "none"');
    expect(SOURCE).not.toContain("offsetHeight;");
  });

  test("displacement uses CSS soft motion and keeps drag class names", () => {
    const css = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    const shiftRule = /\.rk-drag-shift\s*\{[^}]*\}/.exec(css);
    expect(shiftRule).not.toBeNull();
    // Sibling displacement uses soft CSS easing instead of snapping.
    expect(shiftRule![0]).toContain("transform var(--ds-duration-slow) var(--ds-ease-soft)");
    expect(SOURCE).toContain('"rk-drag-row"');
    expect(SOURCE).toContain('"rk-drag-shift"');
  });

  test("drag rules live in @layer utilities and exclude transform/translate from transition", () => {
    // Tailwind v4 puts `.transition` in @layer utilities, which overrides earlier layers regardless of
    // specificity. Placing drag rules in @layer utilities lets the two-class selector win and exclude transform.
    const css = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    const utilBlock = /@layer\s+utilities\s*\{/.exec(css);
    expect(utilBlock, "drag rules must be inside @layer utilities").not.toBeNull();
    // Two-class rule must appear inside @layer utilities.
    const after = css.slice(utilBlock!.index);
    const rowRule = /\.rk-drag-row\.rk-drag-row\s*\{[^}]*\}/.exec(after);
    expect(rowRule, "utilities layer needs two-class specificity over .transition").not.toBeNull();
    expect(rowRule![0]).toContain("transition-property");
    // Neither transform nor translate may be transitioned (would lag behind the pointer).
    expect(rowRule![0]).not.toMatch(/transition-property:[^;}]*(transform|translate)/);
    // Dragged row dims via opacity rather than floating with box-shadow.
    expect(rowRule![0]).toContain("opacity");
    expect(rowRule![0]).not.toContain("box-shadow");
  });

  test("disables text selection during drag via preventDefault and user-select: none", () => {
    // Without preventDefault on pointerdown and user-select: none, Chromium selects text in sibling rows.
    expect(SOURCE).toContain("event.preventDefault()");
    expect(SOURCE).toContain('document.body.style.userSelect = "none"');
    // Cleanup must restore user-select.
    const cleanup = bodyOf(/s\.cleanup = \(\) => /);
    expect(cleanup).toContain("document.body.style.userSelect = previousUserSelect");
  });
});
