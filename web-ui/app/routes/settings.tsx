import * as React from "react";
import { useTranslation } from "react-i18next";
import i18n from "~/i18n";

import { ArrowLeft, Loader2 } from "lucide-react";
import { Link, useLocation, useNavigate } from "react-router";

import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import {
  resolveSettingsLocation,
  resolveSettingsSub,
  settingsPageKey,
  type SettingsLocation,
  type SettingsTabId,
} from "~/components/settings/settings-nav";
import {
  SETTINGS_PAGE_PANEL_ID,
  SettingsPageHeader,
  useSettingsSnapshot,
} from "~/components/settings/settings-panel";
import { SettingsSidebarNav, useSettingsSearchFocus } from "~/components/settings/settings-search";
import { SETTINGS_PAGES, SETTINGS_DOCKED_PAGES } from "~/components/settings/settings-registry";

import { Button } from "~/components/ui/button";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useIsDesktop } from "~/hooks/use-mobile";
import { cn } from "~/lib/utils";
import {
  openSettingsDialog,
  rememberSettingsLocation,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";
import { resetBindingAssistant } from "~/stores/extension-binding-store";

export function meta() {
  return [{ title: i18n.t("settings:nav.meta_title") }];
}

/** Resolve initial full-page location from URL (falling back to remembered/default sub or section). Read-only. */
function initialLocation(search: string): SettingsLocation {
  const fromUrl = resolveSettingsLocation(search);
  const state = useSettingsDialogStore.getState();
  const section = fromUrl?.section ?? state.section;
  return { section, sub: resolveSettingsSub(section, fromUrl?.sub ?? state.subBySection[section]) };
}

// /settings route dispatches between narrow full-page drill-down and desktop modal (handing off deep links
// and navigating back). Always kept for deep links and narrow viewports.
export default function SettingsRoute() {
  const isDesktop = useIsDesktop();
  const location = useLocation();
  const [current, setCurrent] = React.useState<SettingsLocation>(() => initialLocation(location.search));
  // Record deep-linked location into shared memory after commit (avoid store writes during render).
  React.useEffect(() => {
    rememberSettingsLocation(current);
    resetBindingAssistant();
    // Record once on entry; subsequent switches write via SettingsPage go().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return isDesktop ? (
    <SettingsRouteHandoff search={withSettingsLocation(location.search, current.section, current.sub)} />
  ) : (
    <SettingsPage
      location={current}
      onLocation={setCurrent}
      initialContentOpen={resolveSettingsLocation(location.search) !== null}
    />
  );
}

function SettingsRouteHandoff({ search }: { search: string }) {
  const navigate = useNavigate();
  React.useLayoutEffect(() => {
    openSettingsDialog(search);
    // Go back if there is an in-app previous page (modal overlays it), else go home.
    // Use React Router's history.state.idx rather than location.key so navigate(-1) never exits the app.
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) navigate(-1);
    else navigate("/", { replace: true });
    // Hand off once on mount; subsequent search changes are unrelated.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <div className="h-svh bg-background" />;
}

function SettingsPage({
  location,
  onLocation,
  initialContentOpen,
}: {
  location: SettingsLocation;
  onLocation: (location: SettingsLocation) => void;
  initialContentOpen: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { settings, setSettings } = useSettingsSnapshot();
  // Narrow viewports use drill-down navigation (nav list -> full-screen detail with back button) instead of 2-column split.
  const [contentOpen, setContentOpen] = React.useState(initialContentOpen);

  // User navigation: update shared subsection memory and replace URL with clean location (stripping one-shot deep-link params)
  // without pushing history so back still exits settings.
  const go = (section: SettingsTabId, sub: string | null) => {
    const resolved = rememberSettingsLocation({ section, sub });
    onLocation({ section, sub: resolved });
    navigate(`/settings${withSettingsLocation("", section, resolved)}`, { replace: true });
  };
  const pageKey = settingsPageKey(location.section, location.sub);
  useSettingsSearchFocus(pageKey);

  if (!settings) {
    return (
      <div className="flex h-svh flex-col overflow-hidden bg-background">
        <WindowControlsBar className="mt-1.5 mr-2" data-app-titlebar="" />
        <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
          <Loader2 className="mr-2 size-4 animate-spin" />
          {t("settings:common.loading")}
        </div>
      </div>
    );
  }

  const Page = SETTINGS_PAGES[pageKey];
  // Docked pages (independent two-column scroll) share the same list as the modal shell (SETTINGS_DOCKED_PAGES).
  const docked = SETTINGS_DOCKED_PAGES.has(pageKey);

  return (
    <div className="flex h-svh overflow-hidden bg-background">
      <aside
        data-sidebar-surface=""
        data-app-titlebar=""
        className={cn(
          "w-full flex-col bg-sidebar text-sidebar-foreground",
          contentOpen ? "hidden" : "flex",
        )}
      >
        {/* Brand row (shared SidebarBrandRow) + back button & Settings title; both are window drag regions. */}
        <div className="border-b border-divider px-4 pb-3 pt-1">
          <SidebarBrandRow />
          <div className="mt-2 flex items-center gap-2" {...windowDragRegionProps()}>
            <Button asChild size="icon-sm" variant="ghost">
              <Link to="/" aria-label={t("settings:nav.back")}>
                <ArrowLeft className="size-4" />
              </Link>
            </Button>
            <div className="text-sm font-semibold">{t("settings:nav.subtitle")}</div>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col pt-2">
          <SettingsSidebarNav
            active={location.section}
            onSelect={(next) => {
              go(next, useSettingsDialogStore.getState().subBySection[next] ?? null);
              setContentOpen(true);
            }}
            onLocate={(section, sub) => {
              go(section, sub);
              setContentOpen(true);
            }}
            listClassName="px-2 pb-2"
          />
        </div>
      </aside>
      <div
        className={cn(
          "min-w-0 flex-1 flex-col bg-[var(--ds-surface-200)] text-foreground",
          contentOpen ? "flex" : "hidden",
        )}
      >
        <WindowControlsBar className="mt-1.5 mr-2" data-app-titlebar="" />
        <SettingsPageHeader
          key={`header:${location.section}`}
          section={location.section}
          sub={location.sub}
          onSub={(sub) => go(location.section, sub)}
          className="pt-2"
          leading={
            <Button
              size="icon-sm"
              variant="ghost"
              className="-ml-2 shrink-0"
              aria-label={t("settings:nav.back")}
              onClick={() => setContentOpen(false)}
            >
              <ArrowLeft className="size-4" />
            </Button>
          }
        />
        <main className="flex min-h-0 flex-1 flex-col">
          {docked ? (
            // Docked pages skip Radix ScrollArea (its display:table breaks inner scroll height chains) and use a fixed-height
            // overflow container so Split panes manage their own scrolling (stacking cleanly on narrow viewports).
            <div
              key={pageKey}
              id={SETTINGS_PAGE_PANEL_ID}
              role={location.sub ? "tabpanel" : undefined}
              className="mx-auto min-h-0 w-full max-w-5xl animate-in fade-in-0 overflow-y-auto px-6 pt-1 pb-8 duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:animate-none"
            >
              <Page settings={settings} onSettings={setSettings} />
            </div>
          ) : (
            <ScrollArea key={pageKey} className="h-full">
              <div
                id={SETTINGS_PAGE_PANEL_ID}
                role={location.sub ? "tabpanel" : undefined}
                className="mx-auto w-full max-w-5xl px-6 pt-1 pb-8"
              >
                <Page settings={settings} onSettings={setSettings} />
              </div>
            </ScrollArea>
          )}
        </main>
      </div>
    </div>
  );
}
