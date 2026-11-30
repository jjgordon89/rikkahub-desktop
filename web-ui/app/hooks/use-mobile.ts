import * as React from "react";

const MOBILE_BREAKPOINT = 768;
// Matches Tailwind's md breakpoint (48rem; rem in media queries uses browser root font size, unaffected by UI zoom).
const DESKTOP_QUERY = `(min-width: ${MOBILE_BREAKPOINT}px)`;

export function useIsMobile() {
  const [isMobile, setIsMobile] = React.useState<boolean | undefined>(undefined);

  React.useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`);
    const onChange = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };
    mql.addEventListener("change", onChange);
    setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  return !!isMobile;
}

/** Synchronous check for non-React contexts (click handlers, global shortcuts). */
export function isDesktopViewport(): boolean {
  return typeof window === "undefined" || window.matchMedia(DESKTOP_QUERY).matches;
}

function subscribeDesktop(onChange: () => void) {
  const mql = window.matchMedia(DESKTOP_QUERY);
  mql.addEventListener("change", onChange);
  return () => mql.removeEventListener("change", onChange);
}

/**
 * True at md and above. Unlike useIsMobile, returns the true value on the first frame
 * (via useSyncExternalStore), suitable for branching which component tree to render.
 */
export function useIsDesktop(): boolean {
  return React.useSyncExternalStore(subscribeDesktop, isDesktopViewport, () => true);
}
