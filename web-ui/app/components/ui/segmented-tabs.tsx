// Pill segmented controls sharing track + sliding indicator, differing in keyboard semantics:
//  - SegmentedTabs (role=tablist): arrow keys immediately select.
//  - SegmentedControl (role=radiogroup): arrow keys move focus; Space/Enter/click commits.
// All dimensions use rem so they scale with root uiFontSize.
import * as React from "react";

import { cn } from "~/lib/utils";

export interface SegmentedItem<T extends string> {
  value: T;
  label: React.ReactNode;
  disabled?: boolean;
  /**
   * Wrap this item button (SegmentedControl only), e.g. with `<DropdownMenuTrigger asChild>`.
   * Clicking delegates commit to the wrapper instead of immediately selecting.
   */
  wrap?: (button: React.ReactElement) => React.ReactNode;
}

type SegmentedSize = "sm" | "default";

const CONTAINER_SIZE: Record<SegmentedSize, string> = {
  sm: "h-7 p-[0.125rem]",
  default: "h-8 p-[0.1875rem]",
};
const ITEM_SIZE: Record<SegmentedSize, string> = {
  sm: "h-6 px-2.5",
  default: "h-[1.625rem] px-3",
};

interface Indicator {
  left: number;
  top: number;
  width: number;
  height: number;
  animated: boolean;
}

/**
 * Measure the active item to position the sliding thumb (no animation on mount or resize).
 */
function useSegmentIndicator(selectedIndex: number) {
  const containerRef = React.useRef<HTMLDivElement>(null);
  const itemRefs = React.useRef<(HTMLButtonElement | null)[]>([]);
  const selectedRef = React.useRef(selectedIndex);
  selectedRef.current = selectedIndex;
  const [indicator, setIndicator] = React.useState<Indicator | null>(null);

  const measure = React.useCallback((animate: boolean) => {
    const item = itemRefs.current[selectedRef.current];
    if (!item) {
      setIndicator(null);
      return;
    }
    setIndicator((prev) => ({
      left: item.offsetLeft,
      top: item.offsetTop,
      width: item.offsetWidth,
      height: item.offsetHeight,
      animated: animate && prev !== null,
    }));
  }, []);

  React.useLayoutEffect(() => measure(true), [selectedIndex, measure]);

  React.useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(container);
    return () => observer.disconnect();
  }, [measure]);

  return { containerRef, itemRefs, indicator };
}

function SegmentedTrack({
  size,
  stretch,
  className,
  indicator,
  containerRef,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & {
  size: SegmentedSize;
  stretch: boolean;
  indicator: Indicator | null;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  return (
    <div
      ref={containerRef}
      className={cn(
        "relative items-center rounded-[var(--ds-radius-pill)] bg-[var(--ds-on-surface)]",
        stretch ? "flex w-full" : "inline-flex",
        CONTAINER_SIZE[size],
        className,
      )}
      {...props}
    >
      {indicator && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute rounded-[var(--ds-radius-pill)] bg-[var(--ds-surface-100)] shadow-[var(--ds-elevation-100)]",
            indicator.animated &&
              "transition-[left,width] duration-(--ds-duration-base) ease-(--ds-ease-soft) motion-reduce:transition-none",
          )}
          style={{ left: indicator.left, top: indicator.top, width: indicator.width, height: indicator.height }}
        />
      )}
      {children}
    </div>
  );
}

function itemClassName(size: SegmentedSize, stretch: boolean, selected: boolean) {
  return cn(
    "relative z-[1] inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-[var(--ds-radius-pill)] text-xs font-medium leading-none outline-none",
    "transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-swift) focus-visible:ring-2 focus-visible:ring-ring/50",
    "disabled:cursor-not-allowed disabled:opacity-40",
    ITEM_SIZE[size],
    stretch && "flex-1",
    selected
      ? "text-[var(--ds-text-primary)]"
      : "text-[var(--ds-icon)] hover:text-[var(--ds-text-secondary)]",
  );
}

/** Find the next enabled item wrapping around; returns `from` if all are disabled. */
function stepIndex<T extends string>(items: readonly SegmentedItem<T>[], from: number, key: string): number | null {
  const count = items.length;
  if (count === 0) return null;
  const enabled = (index: number) => !items[index]?.disabled;
  const scan = (start: number, delta: number) => {
    for (let i = 0, index = start; i < count; i += 1, index = (index + delta + count) % count) {
      if (enabled(index)) return index;
    }
    return from;
  };
  switch (key) {
    case "ArrowRight":
      return scan((from + 1) % count, 1);
    case "ArrowLeft":
      return scan((from - 1 + count) % count, -1);
    case "Home":
      return scan(0, 1);
    case "End":
      return scan(count - 1, -1);
    default:
      return null;
  }
}

interface SegmentedBaseProps<T extends string> {
  items: readonly SegmentedItem<T>[];
  value: T | null;
  onChange: (value: T) => void;
  size?: SegmentedSize;
  /** Stretch to fill parent width with equal-width items. */
  stretch?: boolean;
  className?: string;
  "aria-label"?: string;
}

/** Navigation segmented tabs (role=tablist); arrow keys select immediately. */
export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  size = "default",
  stretch = false,
  className,
  controls,
  ...aria
}: SegmentedBaseProps<T> & {
  /** ID of the controlled tabpanel element (set as aria-controls on the active tab). */
  controls?: string;
}) {
  const selectedIndex = items.findIndex((item) => item.value === value);
  const { containerRef, itemRefs, indicator } = useSegmentIndicator(selectedIndex);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = stepIndex(items, Math.max(0, selectedIndex), event.key);
    if (next === null) return;
    event.preventDefault();
    itemRefs.current[next]?.focus();
    if (next !== selectedIndex) onChange(items[next].value);
  };

  return (
    <SegmentedTrack
      role="tablist"
      aria-label={aria["aria-label"]}
      size={size}
      stretch={stretch}
      indicator={indicator}
      containerRef={containerRef}
      className={className}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        return (
          <button
            key={item.value}
            ref={(element) => {
              itemRefs.current[index] = element;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={selected ? controls : undefined}
            tabIndex={selected || (selectedIndex < 0 && index === 0) ? 0 : -1}
            disabled={item.disabled}
            className={itemClassName(size, stretch, selected)}
            onClick={() => {
              if (!selected) onChange(item.value);
            }}
          >
            {item.label}
          </button>
        );
      })}
    </SegmentedTrack>
  );
}

/** Form-value segmented control (role=radiogroup); arrow keys move focus, Space/Enter/click commits. */
export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  size = "default",
  stretch = false,
  className,
  disabled = false,
  ...aria
}: SegmentedBaseProps<T> & { disabled?: boolean }) {
  const selectedIndex = items.findIndex((item) => item.value === value);
  const { containerRef, itemRefs, indicator } = useSegmentIndicator(selectedIndex);
  // Roving tabindex focus; resets when leaving the group so Tab lands on the selected item.
  const [focusIndex, setFocusIndex] = React.useState<number | null>(null);
  const tabStop = focusIndex ?? (selectedIndex >= 0 ? selectedIndex : 0);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const next = stepIndex(items, tabStop, event.key);
    if (next === null) return;
    event.preventDefault();
    setFocusIndex(next);
    itemRefs.current[next]?.focus();
  };

  return (
    <SegmentedTrack
      role="radiogroup"
      aria-label={aria["aria-label"]}
      aria-disabled={disabled || undefined}
      size={size}
      stretch={stretch}
      indicator={indicator}
      containerRef={containerRef}
      className={className}
      onKeyDown={onKeyDown}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusIndex(null);
      }}
    >
      {items.map((item, index) => {
        const selected = index === selectedIndex;
        const button = (
          <button
            key={item.value}
            ref={(element) => {
              itemRefs.current[index] = element;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={index === tabStop ? 0 : -1}
            disabled={disabled || item.disabled}
            className={itemClassName(size, stretch, selected)}
            onFocus={() => setFocusIndex(index)}
            onClick={() => {
              if (!selected && !item.wrap) onChange(item.value);
            }}
          >
            {item.label}
          </button>
        );
        return item.wrap ? <React.Fragment key={item.value}>{item.wrap(button)}</React.Fragment> : button;
      })}
    </SegmentedTrack>
  );
}
