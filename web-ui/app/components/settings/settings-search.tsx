// Settings sidebar search: input, results list, and locate-and-highlight hook.
// Shared by modal and full-page shells; indexing/scoring lives in settings-search-index.ts.
import * as React from "react";
import { SearchX } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SETTINGS_PAGE_PANEL_ID, SettingsNavList } from "~/components/settings/settings-panel";
import { settingsNavItem, settingsPageKey, type SettingsTabId } from "~/components/settings/settings-nav";
import { searchSettings, type SettingsSearchEntry } from "~/components/settings/settings-search-index";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SearchInput } from "~/components/ui/search-input";
import { cn } from "~/lib/utils";
import {
  clearSettingsFocus,
  requestSettingsFocus,
  setSettingsNavQuery,
  useSettingsDialogStore,
} from "~/stores/settings-dialog-store";

/**
 * Sidebar navigation with search input above nav list / search results.
 * `focusShortcut` binds Ctrl+F to focus the search input (modal only; full-page leaves Ctrl+F to browser find).
 */
export function SettingsSidebarNav({
  active,
  onSelect,
  onLocate,
  focusShortcut = false,
  listClassName,
}: {
  active: SettingsTabId;
  onSelect: (section: SettingsTabId) => void;
  onLocate: (section: SettingsTabId, sub: string | null) => void;
  focusShortcut?: boolean;
  listClassName?: string;
}) {
  const { t } = useTranslation();
  const query = useSettingsDialogStore((state) => state.navQuery);
  const results = React.useMemo(() => searchSettings(query, t), [query, t]);
  const [highlight, setHighlight] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listId = React.useId();
  const optionId = (index: number) => `${listId}-${index}`;

  React.useEffect(() => setHighlight(0), [query]);

  React.useEffect(() => {
    if (!focusShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== "KeyF") return;
      event.preventDefault();
      event.stopPropagation();
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [focusShortcut]);

  React.useEffect(() => {
    if (!query) return;
    document.getElementById(optionId(highlight))?.scrollIntoView({ block: "nearest" });
    // optionId only depends on stable listId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlight, query]);

  const pick = (entry: SettingsSearchEntry, title: string) => {
    const sub = entry.sub ?? null;
    requestSettingsFocus(
      entry.page
        ? null
        : { page: settingsPageKey(entry.section, sub), title, advanced: entry.advanced === true, tab: entry.tabKey ? t(entry.tabKey) : undefined },
    );
    onLocate(entry.section, sub);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      // Modal clears via Radix Esc guard (settings-dialog.tsx); full-page clears here.
      if (query) {
        event.preventDefault();
        setSettingsNavQuery("");
      }
      return;
    }
    if (results.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setHighlight((index) => (index + 1) % results.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight((index) => (index - 1 + results.length) % results.length);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      const result = results[highlight];
      if (result) pick(result.entry, result.title);
    }
  };

  return (
    <>
      <div className="shrink-0 px-2.5 pb-2">
        <SearchInput
          ref={inputRef}
          value={query}
          onValueChange={setSettingsNavQuery}
          clearLabel={t("settings:nav_search.clear")}
          placeholder={t("settings:nav_search.placeholder")}
          aria-label={t("settings:nav_search.placeholder")}
          role="combobox"
          aria-expanded={query ? true : false}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={query && results.length > 0 ? optionId(highlight) : undefined}
          onKeyDown={onKeyDown}
        />
      </div>
      <ScrollArea className="min-h-0 flex-1">
        {!query ? (
          <SettingsNavList active={active} onSelect={onSelect} className={listClassName} />
        ) : results.length === 0 ? (
          <div id={listId} className="flex flex-col items-center gap-3 px-4 py-10 text-center">
            <SearchX aria-hidden className="size-8 text-[var(--ds-icon)] opacity-40" />
            <p className="text-sm text-[var(--ds-text-tertiary)]">{t("settings:nav_search.no_results")}</p>
          </div>
        ) : (
          <div
            id={listId}
            role="listbox"
            aria-label={t("settings:nav_search.results_label")}
            className={cn("space-y-0.5", listClassName)}
          >
            {results.map((result, index) => {
              const Icon = settingsNavItem(result.entry.section).icon;
              const selected = index === highlight;
              return (
                <div
                  key={index}
                  id={optionId(index)}
                  role="option"
                  aria-selected={selected}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-3 rounded-[var(--ds-radius-md)] px-3 py-2 text-left",
                    selected && "bg-[var(--ds-on-surface)]",
                  )}
                  // Prevent input blur on mousedown so keyboard and mouse selection mix seamlessly.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => setHighlight(index)}
                  onClick={() => pick(result.entry, result.title)}
                >
                  <Icon aria-hidden className="size-[1.125rem] shrink-0 text-[var(--ds-icon)]" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-[var(--ds-text-primary)]">{result.title}</div>
                    {result.breadcrumb ? (
                      <div className="truncate text-[11px] text-[var(--ds-text-tertiary)]">{result.breadcrumb}</div>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </ScrollArea>
    </>
  );
}

const FLASH_ATTR = "data-settings-flash";
const LOCATE_TIMEOUT_MS = 2000;
const LOCATE_INTERVAL_MS = 50;

function isVisible(element: Element): boolean {
  // Elements inside hidden / display:none ancestors have no layout box.
  return element.getClientRects().length > 0;
}

function textOf(element: Element): string {
  return (element.textContent ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Find a setting element by label text: prefers data-settings-label, then buttons/tabs;
 * tries exact match first, then prefix match for labels with suffixes/badges.
 */
function findSettingsItem(panel: HTMLElement, title: string): HTMLElement | null {
  const candidates = Array.from(
    panel.querySelectorAll<HTMLElement>('[data-settings-label], button, [role="tab"]'),
  ).filter(isVisible);
  const hit =
    candidates.find((element) => element.hasAttribute("data-settings-label") && textOf(element) === title) ??
    candidates.find((element) => textOf(element) === title) ??
    candidates.find((element) => element.hasAttribute("data-settings-label") && textOf(element).startsWith(title));
  if (!hit) return null;
  return hit.hasAttribute("data-settings-label")
    ? (hit.closest<HTMLElement>("[data-settings-item]") ?? hit)
    : hit;
}

function flashSettingsItem(element: HTMLElement): void {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({ block: "center", behavior: reduced ? "auto" : "smooth" });
  // Force reflow when re-selecting the same item so the highlight animation replays.
  element.removeAttribute(FLASH_ATTR);
  void element.offsetWidth;
  element.setAttribute(FLASH_ATTR, "");
  window.setTimeout(() => element.removeAttribute(FLASH_ATTR), 1400);
}

/**
 * Locate and highlight a setting after search selection (switches sub-tabs and expands advanced sections
 * as needed). Polls briefly for async content and silently gives up on timeout.
 */
export function useSettingsSearchFocus(pageKey: string): void {
  const target = useSettingsDialogStore((state) => state.focusTarget);
  React.useEffect(() => {
    if (!target || target.page !== pageKey) return;
    let timer = 0;
    let tabDone = !target.tab;
    let expanded = false;
    const deadline = performance.now() + LOCATE_TIMEOUT_MS;
    const step = () => {
      const panel = document.getElementById(SETTINGS_PAGE_PANEL_ID);
      if (panel) {
        if (!tabDone) {
          const tab = Array.from(panel.querySelectorAll<HTMLElement>('[role="tab"]')).find(
            (element) => isVisible(element) && textOf(element) === target.tab,
          );
          if (tab) {
            tabDone = true;
            if (tab.getAttribute("aria-selected") !== "true") {
              tab.click();
              // Wait for next tick after switching tab so the revealed panel has a layout box.
              timer = window.setTimeout(step, LOCATE_INTERVAL_MS);
              return;
            }
          }
        }
        const item = tabDone ? findSettingsItem(panel, target.title) : null;
        if (item) {
          flashSettingsItem(item);
          clearSettingsFocus();
          return;
        }
        if (tabDone && target.advanced && !expanded) {
          const toggle = Array.from(
            panel.querySelectorAll<HTMLElement>('[data-settings-advanced][aria-expanded="false"]'),
          ).find(isVisible);
          if (toggle) {
            expanded = true;
            toggle.click();
          }
        }
      }
      if (performance.now() > deadline) {
        clearSettingsFocus();
        return;
      }
      timer = window.setTimeout(step, LOCATE_INTERVAL_MS);
    };
    timer = window.setTimeout(step, 0);
    return () => window.clearTimeout(timer);
  }, [target, pageKey]);
}
