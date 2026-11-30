// Settings location (section + last-visited subsection per section) and desktop modal open/close state.
// Desktop (md+) uses a modal over the current page; narrow screens use the full-page /settings route.
// Both share subBySection memory and transfer section + sub + query params on resize.
import { create } from "zustand";

import {
  resolveSettingsLocation,
  resolveSettingsSub,
  settingsSubItems,
  type SettingsLocation,
  type SettingsTabId,
} from "~/components/settings/settings-nav";
import { resetBindingAssistant } from "~/stores/extension-binding-store";

interface SettingsDialogState {
  open: boolean;
  /** Current top-level section. Preserved on close so reopening without params returns here. */
  section: SettingsTabId;
  /** Last-visited subsection per section (in-memory only, not persisted across cold starts). */
  subBySection: Partial<Record<SettingsTabId, string>>;
  /**
   * Deep-link query string (e.g. "?section=models&sub=providers&providerId=..."), read via getSettingsParam.
   * One-shot: cleared when the user switches section/subsection so remounts don't re-apply it.
   */
  search: string;
  /** Sidebar settings search query. Shared by both modes (modal Esc clears it before closing). */
  navQuery: string;
  /** Pending setting item to scroll to and highlight after selecting a search result; cleared once located. */
  focusTarget: SettingsFocusTarget | null;
}

/** Target setting item to locate after a search jump. nonce ensures re-selecting the same item re-triggers. */
export interface SettingsFocusTarget {
  /** Target page key: only locates while that page is mounted. */
  page: string;
  title: string;
  /** Inside collapsible Advanced section: auto-expand if row is hidden. */
  advanced: boolean;
  /** In-page segmented tab label to switch to before locating the row. */
  tab?: string;
  nonce: number;
}

export const useSettingsDialogStore = create<SettingsDialogState>(() => ({
  open: false,
  section: "general",
  subBySection: {},
  search: "",
  navQuery: "",
  focusTarget: null,
}));

/** Effective subsection for a section: remembered if valid, else first; null if none. */
export function currentSettingsSub(state: Pick<SettingsDialogState, "section" | "subBySection">): string | null {
  return resolveSettingsSub(state.section, state.subBySection[state.section]);
}

/** Record an explicit subsection in memory; no-op if empty or invalid for that section. */
function rememberSub(
  subBySection: SettingsDialogState["subBySection"],
  location: SettingsLocation,
): SettingsDialogState["subBySection"] {
  if (!settingsSubItems(location.section).some((item) => item.id === location.sub)) return subBySection;
  return { ...subBySection, [location.section]: location.sub! };
}

/** Open modal. Empty search returns to last location and clears stale deep-link params; valid deep link navigates to it. */
export function openSettingsDialog(search = ""): void {
  const location = resolveSettingsLocation(search);
  resetBindingAssistant();
  useSettingsDialogStore.setState((state) => ({
    open: true,
    search,
    navQuery: "",
    focusTarget: null,
    section: location?.section ?? state.section,
    subBySection: location ? rememberSub(state.subBySection, location) : state.subBySection,
  }));
}

export function closeSettingsDialog(): void {
  useSettingsDialogStore.setState({ open: false });
}

export function toggleSettingsDialog(): void {
  if (useSettingsDialogStore.getState().open) closeSettingsDialog();
  else openSettingsDialog();
}

/** User switched top-level section: resolve subsection from memory or default. */
export function setSettingsDialogSection(section: SettingsTabId): void {
  useSettingsDialogStore.setState({ section, search: "" });
}

/** User switched subsection of the current section. */
export function setSettingsDialogSub(sub: string): void {
  useSettingsDialogStore.setState((state) => ({
    search: "",
    subBySection: rememberSub(state.subBySection, { section: state.section, sub }),
  }));
}

export function setSettingsNavQuery(navQuery: string): void {
  useSettingsDialogStore.setState({ navQuery });
}

/**
 * On search result select: clear query and record focusTarget. Caller handles navigation
 * (modal via setSettingsDialogLocation, full page via router) in the same event.
 */
export function requestSettingsFocus(target: Omit<SettingsFocusTarget, "nonce"> | null): void {
  useSettingsDialogStore.setState({
    navQuery: "",
    focusTarget: target ? { ...target, nonce: Date.now() + Math.random() } : null,
  });
}

export function clearSettingsFocus(): void {
  useSettingsDialogStore.setState({ focusTarget: null });
}

/** Atomically set section + subsection in modal (for search selection; fills invalid sub from memory/default). */
export function setSettingsDialogLocation(section: SettingsTabId, sub: string | null): void {
  useSettingsDialogStore.setState((state) => ({
    section,
    search: "",
    subBySection: rememberSub(state.subBySection, { section, sub }),
  }));
}

/**
 * Update location for full-page mode: shares subsection memory without touching modal open/search.
 * Returns resolved subsection for syncing the URL.
 */
export function rememberSettingsLocation(location: SettingsLocation): string | null {
  useSettingsDialogStore.setState((state) => ({
    section: location.section,
    subBySection: rememberSub(state.subBySection, location),
  }));
  return currentSettingsSub(useSettingsDialogStore.getState());
}

/**
 * Rewrite section/sub in a query string (omitting sub if none) while preserving other deep-link params.
 */
export function withSettingsLocation(search: string, section: SettingsTabId, sub: string | null): string {
  const params = new URLSearchParams(search);
  params.set("section", section);
  if (sub) params.set("sub", sub);
  else params.delete("sub");
  return `?${params.toString()}`;
}

/**
 * Single entry point for reading deep-link params (providerId / modelId / tab ...).
 * Reads modal search when open, else window.location.search. Read once on mount.
 */
export function getSettingsParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  const { open, search } = useSettingsDialogStore.getState();
  return new URLSearchParams(open ? search : window.location.search).get(name);
}
