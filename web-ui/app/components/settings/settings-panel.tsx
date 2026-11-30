// Shared settings content: primary nav list, header (title + sub-tabs), and settings snapshot.
// Shared by both full-page (routes/settings.tsx) and modal (settings-dialog.tsx) shells.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { ProxyNavDot } from "~/components/settings/proxy";
import {
  SETTINGS_NAV,
  settingsNavItem,
  settingsSubItems,
  type SettingsTabId,
} from "~/components/settings/settings-nav";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { windowDragRegionProps } from "~/components/window-controls";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { cn } from "~/lib/utils";
import { useSettingsStore } from "~/stores/app-store";

export function SettingsNavList({
  active,
  onSelect,
  className,
}: {
  active: SettingsTabId;
  onSelect: (section: SettingsTabId) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <nav className={cn("space-y-1", className)}>
      {SETTINGS_NAV.map((item) => {
        const Icon = item.icon;
        const selected = item.id === active;
        return (
          <button
            key={item.id}
            type="button"
            aria-current={selected ? "page" : undefined}
            className={cn(
              // Keep font weight/color identical across selected/unselected so label width never shifts.
              "flex w-full items-center gap-3 rounded-[var(--ds-radius-md)] px-3 py-2 text-left text-sm font-medium text-[var(--ds-text-primary)] outline-none transition-all duration-200 focus-visible:ring-2 focus-visible:ring-ring/50",
              selected
                ? "bg-[var(--ds-surface-100)] shadow-[var(--ds-elevation-100)]"
                : "hover:bg-[var(--ds-on-surface)]",
            )}
            onClick={() => onSelect(item.id)}
          >
            <Icon
              className={cn(
                "size-[1.125rem] shrink-0 transition-colors",
                selected ? "text-[var(--ds-text-primary)]" : "text-[var(--ds-icon)]",
              )}
            />
            <span className="min-w-0 truncate">{t(item.labelKey)}</span>
            {/* Topic 10-6: green indicator dot when proxy is running, visible from any settings tab */}
            {item.id === "network" && <ProxyNavDot />}
          </button>
        );
      })}
    </nav>
  );
}

/** ID of the content tabpanel referenced by sub-tab aria-controls. */
export const SETTINGS_PAGE_PANEL_ID = "settings-page-panel";

/**
 * Sticky content header: section title + optional sub-tabs. Acts as window drag region
 * (tab buttons are automatically excluded from drag). `leading` holds full-page back button;
 * `trailing` holds modal close button. Mount with key={section} so tab indicator resets on section switch.
 
 
 */
export function SettingsPageHeader({
  section,
  sub,
  onSub,
  leading,
  trailing,
  className,
}: {
  section: SettingsTabId;
  sub: string | null;
  onSub: (sub: string) => void;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const title = t(settingsNavItem(section).labelKey);
  const subs = settingsSubItems(section);
  return (
    <div className={cn("shrink-0 select-none px-6 pt-4", className)} {...windowDragRegionProps()}>
      <div className="flex min-h-8 items-center gap-2 pb-3">
        {leading}
        <h2 className="min-w-0 truncate text-lg font-semibold text-[var(--ds-text-primary)]">{title}</h2>
        {trailing != null && <div className="ml-auto flex shrink-0 items-center">{trailing}</div>}
      </div>
      {subs.length > 0 && (
        // Allow horizontal scroll without wrapping on narrow screens (negative margin keeps focus ring unclipped).
        <div className="-mx-1 overflow-x-auto px-1 pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <SegmentedTabs
            aria-label={title}
            items={subs.map((item) => ({ value: item.id, label: t(item.labelKey) }))}
            value={sub}
            onChange={onSub}
            controls={SETTINGS_PAGE_PANEL_ID}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Settings snapshot for the page (SSE snapshot is authoritative; optimistic saves write here too).
 * Fetches once if snapshot has not arrived yet (e.g. cold start directly into settings).
 */
export function useSettingsSnapshot() {
  const settings = useSettingsStore((state) => state.settings);
  const setSettings = useSettingsStore((state) => state.setSettings);
  React.useEffect(() => {
    if (settings) return;
    refreshSettingsStore().catch((error: Error) => toast.error(error.message));
  }, [settings]);
  return { settings, setSettings };
}
