import * as React from "react";
import { Copy, Minus, Square, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "~/lib/utils";

// Borderless window controls bar in normal document flow (not a fixed overlay).
// Hidden in browser dev preview.

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

type WindowApi = {
  minimize: () => Promise<void>;
  toggleMaximize: () => Promise<void>;
  close: () => Promise<void>;
  startDragging: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  onResized: (handler: () => void) => Promise<() => void>;
};

async function loadWindowApi(): Promise<WindowApi | null> {
  if (!isTauri()) return null;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    return {
      minimize: () => win.minimize(),
      toggleMaximize: () => win.toggleMaximize(),
      close: () => win.close(),
      startDragging: () => win.startDragging(),
      isMaximized: () => win.isMaximized(),
      onResized: (handler) => win.onResized(handler).then((unlisten) => () => unlisten()),
    };
  } catch (err) {
    console.warn("[window-controls] failed to load Tauri window API", err);
    return null;
  }
}

// Module-level cache for Tauri window API shared across controls and drag regions.
let cachedApi: Promise<WindowApi | null> | null = null;
function windowApi(): Promise<WindowApi | null> {
  cachedApi ??= loadWindowApi();
  return cachedApi;
}

function runWindowAction(fn: (api: WindowApi) => Promise<void>) {
  void windowApi().then((api) => {
    if (!api) return;
    fn(api).catch((err) => console.warn("[window-controls] window action failed", err));
  });
}

// Calling startDragging() on mousedown is more reliable than data-tauri-drag-region in WebView2.
// Skip interactive descendants (button, a, input, label, role=button, etc.) so clicks aren't swallowed.
const INTERACTIVE_SELECTOR = "button, a, input, select, textarea, label, [role='button']";
function handleDragMouseDown(event: React.MouseEvent<HTMLElement>) {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;
  runWindowAction((api) => api.startDragging());
}
function handleDragDoubleClick(event: React.MouseEvent<HTMLElement>) {
  if (event.button !== 0) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest(INTERACTIVE_SELECTOR)) return;
  event.preventDefault();
  runWindowAction((api) => api.toggleMaximize());
}

/** Spread onto any element to make it a window drag region (double-click maximizes; interactive children unaffected). */
export function windowDragRegionProps() {
  return {
    "data-tauri-drag-region": true,
    onMouseDown: handleDragMouseDown,
    onDoubleClick: handleDragDoubleClick,
  } as const;
}

/** Spread onto drag regions inside the titlebar overlay (visibility:visible exempts it from the invisible wrapper). */
export function titlebarOverlayDragRegionProps() {
  return {
    ...windowDragRegionProps(),
    "data-titlebar-overlay": true,
  } as const;
}

export function WindowControlsBar({
  className,
  alwaysVisible = false,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & {
  className?: string;
  /** Force rendering outside Tauri (used by the settings modal titlebar overlay). Defaults to false. */
  alwaysVisible?: boolean;
}) {
  const { t } = useTranslation("page");
  const [maximized, setMaximized] = React.useState(false);
  const [tauri, setTauri] = React.useState(false);

  React.useEffect(() => {
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void (async () => {
      const api = await windowApi();
      if (cancelled) return;
      setTauri(api != null);
      if (!api) return;
      try {
        setMaximized(await api.isMaximized());
      } catch {
        // Fall back to false if initial state is unavailable.
      }
      try {
        dispose = await api.onResized(async () => {
          try {
            setMaximized(await api.isMaximized());
          } catch {
            // ignore
          }
        });
      } catch {
        // Best-effort listener registration.
      }
    })();
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // Do not render window controls in browser preview unless forced.
  if (!tauri && !alwaysVisible) return null;

  return (
    <div
      data-titlebar-chrome=""
      {...windowDragRegionProps()}
      {...props}
      className={cn(
        "flex h-[22px] shrink-0 select-none items-center justify-end",
        className,
      )}
    >
      {(tauri || alwaysVisible) ? (
        <div className="flex h-full items-center">
          <WindowControlButton
            variant="default"
            ariaLabel={t("window_controls.minimize")}
            onClick={() => runWindowAction((api) => api.minimize())}
          >
            <Minus className="size-3.5" strokeWidth={1.5} />
          </WindowControlButton>
          <WindowControlButton
            variant="default"
            ariaLabel={maximized ? t("window_controls.restore") : t("window_controls.maximize")}
            onClick={() => runWindowAction((api) => api.toggleMaximize())}
          >
            {maximized ? (
              <Copy className="size-3 -scale-x-100" strokeWidth={1.5} />
            ) : (
              <Square className="size-3" strokeWidth={1.5} />
            )}
          </WindowControlButton>
          <WindowControlButton
            variant="danger"
            ariaLabel={t("window_controls.close")}
            onClick={() => runWindowAction((api) => api.close())}
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </WindowControlButton>
        </div>
      ) : null}
    </div>
  );
}

function WindowControlButton({
  children,
  onClick,
  ariaLabel,
  variant,
}: {
  children: React.ReactNode;
  onClick: () => void;
  ariaLabel: string;
  variant: "default" | "danger";
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        "flex h-5 w-10 items-center justify-center rounded-md text-muted-foreground transition-all duration-150 active:scale-95",
        variant === "default" && "hover:bg-[var(--ds-on-surface)] hover:text-foreground active:bg-[var(--ds-on-surface-active)]",
        variant === "danger" &&
          "hover:bg-destructive hover:text-destructive-foreground active:bg-destructive/80",
      )}
    >
      {children}
    </button>
  );
}
