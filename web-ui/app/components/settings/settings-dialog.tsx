// Desktop (md+) settings modal: overlays and blurs the main UI without unmounting it
// (preserving conversations and drafts). Mounted in root and controlled by settings-dialog-store.
// On narrow viewports, hands off to the full-page /settings route (reverse handoff in routes/settings.tsx).
import * as React from "react";
import { Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";

import { settingsPageKey } from "~/components/settings/settings-nav";
import { SETTINGS_DOCKED_PAGES, SETTINGS_PAGES } from "~/components/settings/settings-registry";
import {
  SETTINGS_PAGE_PANEL_ID,
  SettingsPageHeader,
  useSettingsSnapshot,
} from "~/components/settings/settings-panel";
import { SettingsSidebarNav, useSettingsSearchFocus } from "~/components/settings/settings-search";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "~/components/ui/dialog";
import { Kbd } from "~/components/ui/kbd";
import { ScrollArea } from "~/components/ui/scroll-area";
import { windowDragRegionProps } from "~/components/window-controls";
import { useIsDesktop } from "~/hooks/use-mobile";
import { areHotkeysPaused } from "~/lib/hotkey-events";
import { DEFAULT_KEYBINDINGS, formatToken, normalizeTokens } from "~/lib/hotkeys";
import { onStartupPending, onWebAuthRequired } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import {
  closeSettingsDialog,
  currentSettingsSub,
  setSettingsDialogLocation,
  setSettingsDialogSection,
  setSettingsDialogSub,
  setSettingsNavQuery,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";

export function SettingsDialog() {
  const open = useSettingsDialogStore((state) => state.open);
  const isDesktop = useIsDesktop();
  const navigate = useNavigate();

  React.useEffect(() => {
    if (!open || isDesktop) return;
    const state = useSettingsDialogStore.getState();
    closeSettingsDialog();
    navigate(`/settings${withSettingsLocation(state.search, state.section, currentSettingsSub(state))}`);
  }, [open, isDesktop, navigate]);

  // Yield to the login wall and startup migration screen (which sit below the modal portal) so the modal cannot overlay them.
  React.useEffect(() => {
    const disposeAuth = onWebAuthRequired(() => closeSettingsDialog());
    const disposeStartup = onStartupPending(() => closeSettingsDialog());
    return () => {
      disposeAuth();
      disposeStartup();
    };
  }, []);

  return (
    <Dialog
      open={open && isDesktop}
      onOpenChange={(next) => {
        if (!next) closeSettingsDialog();
      }}
    >
      <DialogContent
        showCloseButton={false}
        overlayClassName="backdrop-blur-sm"
        // Full-screen backdrop-blur overlay: blurs the real titlebar underneath while a pixel-identical
        // overlay copy (see titlebar-overlay.tsx) stays crisp and interactive on top.
        overlayProps={{
          "data-settings-overlay": true,
        } as React.HTMLAttributes<HTMLDivElement>}
        // Let Esc cancel hotkey recording or clear sidebar search before closing the settings modal.
        onEscapeKeyDown={(event) => {
          if (areHotkeysPaused()) {
            event.preventDefault();
            return;
          }
          if (useSettingsDialogStore.getState().navQuery) {
            event.preventDefault();
            setSettingsNavQuery("");
          }
        }}
        // Focus the active section's nav item instead of Radix's default first focusable element.
        onOpenAutoFocus={(event) => {
          const active = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>(
            'nav [aria-current="page"]',
          );
          if (!active) return;
          event.preventDefault();
          active.focus({ preventScroll: true });
        }}
        className="flex h-[min(720px,calc(100svh-48px))] w-[min(1060px,calc(100vw-32px))] max-w-none gap-0 overflow-hidden bg-[var(--ds-surface-200)] p-0 duration-(--ds-duration-fast) ease-(--ds-ease-swift) data-[state=closed]:zoom-out-[0.985] data-[state=open]:zoom-in-[0.985] sm:max-w-none motion-reduce:animate-none"
        style={{
          // Centered against the full viewport; offset is handled by base translate-x/y-[-50%] (avoid adding transform).
          top: "50%",
        }}
      >
        <SettingsDialogBody />
      </DialogContent>
    </Dialog>
  );
}

function SettingsDialogBody() {
  const { t } = useTranslation();
  const section = useSettingsDialogStore((state) => state.section);
  const sub = useSettingsDialogStore(currentSettingsSub);
  const { settings, setSettings } = useSettingsSnapshot();
  const pageKey = settingsPageKey(section, sub);
  const Page = SETTINGS_PAGES[pageKey];
  const docked = SETTINGS_DOCKED_PAGES.has(pageKey);
  useSettingsSearchFocus(pageKey);

  return (
    <>
      <aside className="flex w-56 shrink-0 flex-col bg-[var(--ds-surface-300)]">
        <div
          className="flex shrink-0 select-none items-center gap-1.5 px-4 pt-4 pb-2"
          {...windowDragRegionProps()}
        >
          <DialogTitle className="text-sm font-medium text-[var(--ds-text-secondary)]">
            {t("settings:nav.dialog_title")}
          </DialogTitle>
          <OpenSettingsShortcut />
          <DialogDescription className="sr-only">{t("settings:nav.subtitle")}</DialogDescription>
        </div>
        <SettingsSidebarNav
          active={section}
          onSelect={setSettingsDialogSection}
          onLocate={setSettingsDialogLocation}
          focusShortcut
          listClassName="px-2 pb-3"
        />
      </aside>
      <div className="relative flex min-w-0 flex-1 flex-col">
        {/* Header doubles as a window drag handle while the modal is open; buttons inside are excluded from dragging. */}
        <SettingsPageHeader
          key={`header:${section}`}
          section={section}
          sub={sub}
          onSub={setSettingsDialogSub}
          trailing={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mr-2 text-muted-foreground hover:text-foreground"
              aria-label={t("settings:nav.close")}
              title={t("settings:nav.close")}
              onClick={closeSettingsDialog}
            >
              <X className="size-4" />
            </Button>
          }
        />
        {settings ? (
          // Keyed by pageKey to reset scroll and replay fade-in on navigation. Docked split pages
          // bypass Radix ScrollArea (whose display:table wrapper breaks height:100% scrolling) and
          // use a fixed-height container; overflow-y-auto takes over when stacked on narrow widths.
          docked ? (
            <div
              key={pageKey}
              id={SETTINGS_PAGE_PANEL_ID}
              role={sub ? "tabpanel" : undefined}
              className="flex min-h-0 flex-1 animate-in fade-in-0 flex-col overflow-x-hidden overflow-y-auto px-6 pt-1 pb-8 duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:animate-none"
            >
              <Page settings={settings} onSettings={setSettings} />
            </div>
          ) : (
            <ScrollArea key={pageKey} className="min-h-0 flex-1">
              <div
                id={SETTINGS_PAGE_PANEL_ID}
                role={sub ? "tabpanel" : undefined}
                className="min-h-full px-6 pt-1 pb-8 animate-in fade-in-0 duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:animate-none"
              >
                <Page settings={settings} onSettings={setSettings} />
              </div>
            </ScrollArea>
          )
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" />
            {t("settings:common.loading")}
          </div>
        )}
      </div>
    </>
  );
}

/** Shortcut hint next to the title showing the active binding (hidden when disabled). */
function OpenSettingsShortcut() {
  const binding = useSettingsStore((state) => state.settings?.keybindings?.openSettings) ??
    DEFAULT_KEYBINDINGS.openSettings;
  if (!binding.enabled || !binding.keys?.length) return null;
  return (
    <span className="flex items-center gap-0.5" aria-hidden="true">
      {normalizeTokens(binding.keys).map((token) => (
        <Kbd key={token}>{formatToken(token)}</Kbd>
      ))}
    </span>
  );
}
