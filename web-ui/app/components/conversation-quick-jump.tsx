import * as React from "react";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";

export function getConversationMessageAnchorId(messageId: string): string {
  return `message-anchor-${messageId}`;
}

export interface ConversationQuickJumpItem {
  id: string;
  role: string;
  preview?: string;
}

interface ConversationQuickJumpProps {
  items: ConversationQuickJumpItem[];
  /** Index of the top visible message (from virtualizer rangeChanged), used to approximate active turn. */
  activeIndex: number;
  /** Jump to a message index when clicked; bridged to virtualizer scrollToIndex by parent. */
  onItemClick: (index: number) => void;
}

function getRoleLineClass(role: string): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") {
    return "bg-primary/35 hover:bg-primary/60";
  }

  if (normalizedRole === "ASSISTANT") {
    return "bg-foreground/25 hover:bg-foreground/50";
  }

  return "bg-muted hover:bg-foreground/40";
}

function getRoleDotClass(role: string): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") {
    return "bg-primary";
  }

  if (normalizedRole === "ASSISTANT") {
    return "bg-foreground";
  }

  return "bg-foreground/80";
}

function getRoleLabel(
  role: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const normalizedRole = role.toUpperCase();
  if (normalizedRole === "USER") return t("quick_jump.role_user");
  if (normalizedRole === "ASSISTANT") return t("quick_jump.role_assistant");
  return t("quick_jump.role_message");
}

// Performance fix for large conversations: memoized row buttons + a single shared hover preview popover
// instead of one Radix Tooltip per turn (O(1) vs O(n) instances; active changes only repaint 2 rows).
const QuickJumpRow = React.memo(function QuickJumpRow({
  item,
  index,
  isActive,
  onItemClick,
  onHover,
  onLeave,
}: {
  item: ConversationQuickJumpItem;
  index: number;
  isActive: boolean;
  onItemClick: (index: number) => void;
  onHover: (index: number, el: HTMLElement) => void;
  onLeave: () => void;
}) {
  const { t } = useTranslation();
  const roleLabel = getRoleLabel(item.role, t);

  return (
    <button
      type="button"
      data-jump-index={index}
      className="flex w-8 items-center justify-start gap-1 transition-colors"
      aria-label={t("quick_jump.jump_to_message", {
        index: index + 1,
        role: roleLabel,
      })}
      onClick={() => {
        onItemClick(index);
      }}
      onMouseEnter={(event) => onHover(index, event.currentTarget)}
      onFocus={(event) => onHover(index, event.currentTarget)}
      onMouseLeave={onLeave}
      onBlur={onLeave}
    >
      <span
        className={cn(
          "h-1.5 w-5 rounded-full transition-colors",
          getRoleLineClass(item.role),
          isActive && "bg-foreground/80",
        )}
      />
      <span
        className={cn(
          "size-1.5 rounded-full transition-opacity duration-200",
          getRoleDotClass(item.role),
          isActive ? "animate-pulse opacity-100" : "opacity-0",
        )}
      />
    </button>
  );
});

export const ConversationQuickJump = React.memo(function ConversationQuickJump({
  items,
  activeIndex,
  onItemClick,
}: ConversationQuickJumpProps) {
  const { t } = useTranslation();
  const canQuickJump = items.length > 1;
  const safeActiveIndex = Math.max(0, Math.min(activeIndex, items.length - 1));
  const listRef = React.useRef<HTMLDivElement>(null);

  // Singleton hover preview popover (replaces per-row Radix Tooltip), styled like ui/tooltip.tsx TooltipContent.
  const [hovered, setHovered] = React.useState<{
    index: number;
    left: number;
    top: number;
  } | null>(null);

  const handleHover = React.useCallback((index: number, el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    setHovered({ index, left: rect.left - 8, top: rect.top + rect.height / 2 });
  }, []);

  const clearHover = React.useCallback(() => setHovered(null), []);

  // Independent scrollable turn list: active-follow uses nearest-edge scrolling so manual wheel browsing
  // isn't interrupted, while keeping the active turn visible when the conversation scrolls.
  React.useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const activeEl = list.querySelector<HTMLElement>(`[data-jump-index="${safeActiveIndex}"]`);
    if (!activeEl) return;
    const listRect = list.getBoundingClientRect();
    const activeRect = activeEl.getBoundingClientRect();
    const activeTop = activeRect.top - listRect.top;
    const activeBottom = activeTop + activeRect.height;
    if (activeTop < 0) {
      list.scrollTop += activeTop;
    } else if (activeBottom > list.clientHeight) {
      list.scrollTop += activeBottom - list.clientHeight;
    }
  }, [safeActiveIndex]);

  if (!canQuickJump) {
    return null;
  }

  const hoveredItem = hovered ? items[hovered.index] : undefined;

  return (
    // Floats along the right edge of the message column (max-w-3xl = 48rem). Shown only when @container/timeline
    // is >= 52rem (48rem + 4rem gutter) so split panes / narrow windows hide it instead of overlapping text.
    <div className="pointer-events-none absolute inset-y-0 left-1/2 z-20 hidden w-full max-w-3xl -translate-x-1/2 @min-[52rem]/timeline:block">
      <div className="pointer-events-auto absolute inset-y-4 -right-5 flex flex-col justify-center">
        <div
          ref={listRef}
          className="flex min-h-0 flex-col items-start gap-1 overflow-y-auto"
          onMouseLeave={clearHover}
        >
          {items.map((item, index) => (
            <QuickJumpRow
              key={`quick-jump-${item.id}`}
              item={item}
              index={index}
              isActive={index === safeActiveIndex}
              onItemClick={onItemClick}
              onHover={handleHover}
              onLeave={clearHover}
            />
          ))}
          <div className="mt-1 w-5 text-center text-micro text-muted-foreground/80 tabular-nums">
            {safeActiveIndex + 1}/{items.length}
          </div>
        </div>
      </div>
      {hovered && hoveredItem ? (
        <div
          className="pointer-events-none fixed z-50 max-w-64 -translate-x-full -translate-y-1/2 rounded-md bg-foreground px-3 py-1.5 text-left text-xs text-balance text-background shadow-elevated"
          style={{ left: hovered.left, top: hovered.top }}
        >
          <div className="space-y-0.5">
            <div className="text-mini text-background/75">
              {hovered.index + 1}/{items.length} · {getRoleLabel(hoveredItem.role, t)}
            </div>
            <div>{hoveredItem.preview?.trim() || t("quick_jump.no_preview")}</div>
          </div>
        </div>
      ) : null}
    </div>
  );
});
