// components/settings/drag-reorder.ts — Pointer-driven drag-to-reorder for settings lists (projection-based).
//
// A single module-level controller handles dragging for all settings lists (providers, assistants,
// search, voice, extensions). Pointer-driven instead of HTML5 DnD so sibling rows smoothly displace.
//
// Architecture: DOM order stays fixed during drag (transforms only, like dnd-kit verticalListSortingStrategy):
//   - Dragged row: follows pointer via `translate` with no transition;
//   - Sibling rows: shift by +/-step based on projected target slot, animated via CSS transition;
//   - Drop: insertBefore once into final slot, clear transforms, and invoke onMove with no visual jump.
//
// Slot calculation uses a uniform arithmetic model (first-row offset + i * step) rather than
// reading mid-transition rects, avoiding oscillation.
//
// Details:
//   - Drag activation threshold prevents accidental drags on click;
//   - Auto-scrolls when pointer nears top/bottom of scroll container;
//   - Respects prefers-reduced-motion (instant displacement, same reorder logic).
//
// Zero dependencies and leaves complex DropdownMenu row structures untouched.
import * as React from "react";

/** DOM-side state for an active drag session (avoids React setState at 60fps). */
type DragSession = {
  /** The dragged row element. */
  dragEl: HTMLElement;
  /** List container (common parent of sortable rows); used as the stable scroll anchor. */
  list: HTMLElement;
  /** Sortable rows in initial DOM order (fixed throughout drag). */
  rows: HTMLElement[];
  /** Initial slot index (onMove `from`). */
  from: number;
  /** Current projected slot index (onMove `to` on drop). */
  current: number;
  /** Initial pointer Y; dragged row shift = clientY - startY. */
  startY: number;
  /** Slot geometry: first row offset relative to container, and row step (height + gap). */
  slotOffset: number;
  slotStep: number;
  /** Commit callback invoked on drop. */
  onCommit: (from: number, to: number) => void;
  /** Nearest scrollable ancestor (null disables auto-scroll). */
  scroller: HTMLElement | null;
  /** Auto-scroll animation frame handle. */
  scrollRaf: number;
  /** Teardown callback (remove classes, clear transforms, restore cursor). */
  cleanup: () => void;
};

let session: DragSession | null = null;

/** CSS classes for dragged and displaced rows (defined in app.css). */
const DRAGGING_CLASS = "rk-drag-row";
const SHIFTING_CLASS = "rk-drag-shift";

/** Find the nearest vertically scrollable ancestor (overflow-y: auto/scroll). */
function findScroller(element: HTMLElement): HTMLElement | null {
  let node = element.parentElement;
  while (node && node !== document.body) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
    node = node.parentElement;
  }
  return null;
}

/**
 * Project the dragged row center to a target slot (0..count) using a center-to-center model:
 *   n = floor((pointerShift + rowHeight / 2) / step), to = clamp(from + n, 0, count).
 * Uses pure rowHeight/2 (not step/2) so inter-row gaps do not accumulate across multiple rows.
 */
function dropSlotAt(s: DragSession, pointerShift: number): number {
  const count = s.rows.length;
  const step = s.slotStep;
  const H = s.rows[s.from].getBoundingClientRect().height;
  if (step <= 0 || H <= 0) return s.from;
  const n = Math.floor((pointerShift + H / 2) / step);
  return Math.min(count, Math.max(0, s.from + n));
}

/**
 * Update sibling row transforms for projected slot `to`:
 *   Moving down (to > from): rows in (from, to] shift -step;
 *   Moving up (to < from): rows in [to, from) shift +step;
 *   All other rows shift 0.
 */
function projectShifts(s: DragSession, to: number): void {
  const step = s.slotStep;
  for (let i = 0; i < s.rows.length; i++) {
    const row = s.rows[i];
    if (row === s.dragEl) continue;
    let shift = 0;
    if (to > s.from) {
      if (i > s.from && i <= to) shift = -step;
    } else if (to < s.from) {
      if (i >= to && i < s.from) shift = step;
    }
    // Only write when target changes to avoid interrupting an active transition.
    const next = shift === 0 ? "" : `translateY(${shift}px)`;
    if (row.style.transform !== next) row.style.transform = next;
  }
}

/** Auto-scroll when pointer is within 32px of the scroll container top/bottom edge. */
function autoScrollTick(s: DragSession, clientY: number): void {
  const scroller = s.scroller;
  if (scroller) {
    const rect = scroller.getBoundingClientRect();
    const edge = 32;
    const top = rect.top + edge;
    const bottom = rect.bottom - edge;
    let speed = 0;
    if (clientY < top) speed = -Math.min(12, (top - clientY) / 2 + 2);
    else if (clientY > bottom) speed = Math.min(12, (clientY - bottom) / 2 + 2);
    if (speed !== 0) {
      scroller.scrollTop += speed;
      dragMove(s, clientY);
    }
  }
  s.scrollRaf = requestAnimationFrame(() => autoScrollTick(s, clientY));
}

function dragMove(s: DragSession, clientY: number): void {
  const pointerShift = clientY - s.startY;
  // Compute projected slot from pointerShift; DOM order stays fixed so frame updates remain stable.
  const to = dropSlotAt(s, pointerShift);
  s.current = to;
  projectShifts(s, to);
  // Use CSS `translate` instead of `transform` so it stays independent of sibling transform transitions.
  s.dragEl.style.translate = `0 ${pointerShift}px`;
}

/**
 * Entry point for drag handles (`data-drag-handle`) inside sortable rows (`data-sort-id`).
 */
export function startRowDrag(event: React.PointerEvent, onCommit: (from: number, to: number) => void): void {
  if (event.button !== 0) return;
  // Prevent native text selection drag from interfering with pointer-driven reorder.
  event.preventDefault();
  const handle = event.currentTarget as HTMLElement;
  const row = handle.closest<HTMLElement>("[data-sort-id]");
  const list = row?.parentElement;
  if (!row || !list) return;
  const rows = Array.from(list.children).filter(
    (node): node is HTMLElement => node instanceof HTMLElement && node.hasAttribute("data-sort-id"),
  );
  const from = rows.indexOf(row);
  if (from === -1) return;

  // Do not mutate DOM until pointer moves past 6px threshold (click stays a normal click).
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const startY = event.clientY;
  let started = false;

  const onMove = (e: PointerEvent) => {
    if (!started) {
      if (Math.abs(e.clientY - startY) < 6) return;
      started = true;
      begin(e.clientY);
    }
    dragMove(session!, e.clientY);
  };

  const finish = (commit: boolean) => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    const s = session;
    session = null;
    if (!s) return;
    const toIndex = s.current;
    // Reorder DOM to match the projected slot before clearing transforms so drop has no jump.
    if (commit && toIndex !== s.from) {
      const visible = s.rows.filter((r) => r !== s.dragEl);
      const anchor = visible[toIndex] ?? null;
      if (anchor) list.insertBefore(s.dragEl, anchor);
      else list.appendChild(s.dragEl);
    }
    s.cleanup();
    if (commit && toIndex !== s.from) onCommit(s.from, toIndex);
  };
  const onUp = () => finish(true);
  const onCancel = () => finish(false);

  const begin = (clientY: number) => {
    // Measure slot geometry before any transitions start, anchored to the list container.
    const scroller = findScroller(row);
    const firstRect = rows[0].getBoundingClientRect();
    const nextRect = rows[1]?.getBoundingClientRect();
    // Row step = top delta between adjacent rows (including gap); 0 for single-row lists.
    const step = nextRect ? nextRect.top - firstRect.top : 0;
    const slotOffset = firstRect.top - list.getBoundingClientRect().top;
    const s: DragSession = {
      dragEl: row,
      list,
      rows,
      from,
      current: from,
      startY: clientY,
      slotOffset,
      slotStep: step,
      onCommit,
      scroller,
      scrollRaf: 0,
      cleanup: () => {},
    };
    session = s;
    row.classList.add(DRAGGING_CLASS);
    if (reduced) row.classList.add("rk-drag-instant");
    for (const other of rows) {
      if (other !== row) other.classList.add(SHIFTING_CLASS);
    }
    // Disable text selection for the entire drag session to prevent accidental highlights.
    const previousUserSelect = document.body.style.userSelect;
    document.body.classList.add("rk-dragging-cursor");
    document.body.style.userSelect = "none";
    s.cleanup = () => {
      cancelAnimationFrame(s.scrollRaf);
      row.classList.remove(DRAGGING_CLASS, "rk-drag-instant");
      row.style.translate = "";
      for (const other of rows) {
        other.classList.remove(SHIFTING_CLASS);
        other.style.transform = "";
      }
      document.body.classList.remove("rk-dragging-cursor");
      document.body.style.userSelect = previousUserSelect;
    };
    s.scrollRaf = requestAnimationFrame(() => autoScrollTick(s, clientY));
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
}
