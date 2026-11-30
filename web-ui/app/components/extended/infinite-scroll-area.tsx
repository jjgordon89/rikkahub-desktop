import * as React from "react";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";

export interface InfiniteScrollAreaProps extends Omit<React.ComponentProps<"div">, "id"> {
  /** Currently loaded item count (triggers near-bottom re-evaluation on change) */
  dataLength: number;
  /** Load next page. Must be safe to call repeatedly (in-flight dedup handled by data layer) */
  next: () => void;
  /** Whether more items are available */
  hasMore: boolean;
  /** Element shown at the bottom of the list when hasMore is true */
  loader?: React.ReactNode;
  /** Stable scroll container id for external lookup (e.g. scroll-to-top) */
  scrollTargetId?: string;
}

/** Pixel threshold from bottom to trigger prefetch */
const LOAD_THRESHOLD_PX = 200;

// Replaces react-infinite-scroll-component whose internal actionTriggered latch permanently
// deadlocked whenever next() did not increase dataLength (e.g. transient error or discarded response).
// This implementation is latch-free: re-evaluates near-bottom on every scroll/data change and relies
// on the data layer's in-flight guard for deduplication.
function InfiniteScrollArea({
  className,
  children,
  dataLength,
  next,
  hasMore,
  loader,
  scrollTargetId = "infinite-scroll-target",
  onScroll,
  ...props
}: InfiniteScrollAreaProps) {
  const { t } = useTranslation();
  const containerRef = React.useRef<HTMLDivElement>(null);

  const maybeLoad = React.useCallback(() => {
    const el = containerRef.current;
    if (!el || !hasMore) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceToBottom <= LOAD_THRESHOLD_PX) {
      next();
    }
  }, [hasMore, next]);

  const handleScroll = React.useCallback(
    (event: React.UIEvent<HTMLDivElement>) => {
      onScroll?.(event);
      maybeLoad();
    },
    [maybeLoad, onScroll],
  );

  // Scroll events only cover user scrolling; also re-check when:
  // 1) content is shorter than the viewport (no scrollbar), or
  // 2) still near bottom after a page loads. Measure after rAF DOM commit.
  React.useEffect(() => {
    if (!hasMore) return;
    const rafId = requestAnimationFrame(maybeLoad);
    return () => cancelAnimationFrame(rafId);
  }, [dataLength, hasMore, maybeLoad]);

  return (
    <div
      ref={containerRef}
      data-slot="infinite-scroll-area"
      id={scrollTargetId}
      onScroll={handleScroll}
      className={cn("styled-scrollbar min-h-0 flex-1 overflow-y-auto", className)}
      {...props}
    >
      {children}
      {hasMore &&
        (loader ?? (
          <div className="px-2 py-2 text-center text-xs text-muted-foreground">
            {t("infinite_scroll.load_more")}
          </div>
        ))}
    </div>
  );
}

export { InfiniteScrollArea };
