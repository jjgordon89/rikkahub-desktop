// Single source of truth for settings navigation. Pure data + functions with no React/component
// imports so search indexing, deep-link parsing, and hotkeys can import it safely.
//
// All top-level/sub-level sections and groups are defined exclusively here; layouts and
// routing derive from this table to prevent drift.
import {
  Blocks,
  Bot,
  Boxes,
  Brain,
  ChartNoAxesColumn,
  Database,
  Globe,
  Heart,
  Info,
  Mic,
  Palette,
  Settings,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

export interface SettingsSubItem {
  /** Sub-section id (kebab-case). Used in ?sub= URL params and search index; avoid renaming. */
  readonly id: string;
  readonly labelKey: string;
}

export interface SettingsNavItem {
  /** Top-level section id (kebab-case). Used in ?section= URL params and search index. */
  readonly id: string;
  readonly labelKey: string;
  readonly icon: LucideIcon;
  /** Omit when there are no sub-sections (do not pass an empty array); sub-tabs render only when `children` is present. */
  readonly children?: readonly SettingsSubItem[];
}

export const SETTINGS_NAV = [
  {
    id: "general",
    labelKey: "settings:nav.general",
    icon: Settings,
    children: [
      { id: "profile", labelKey: "settings:subnav.general.profile" },
      { id: "app", labelKey: "settings:subnav.general.app" },
    ],
  },
  { id: "assistants", labelKey: "settings:nav.assistants", icon: Bot },
  {
    id: "models",
    labelKey: "settings:nav.models",
    icon: Boxes,
    children: [
      { id: "providers", labelKey: "settings:subnav.models.providers" },
      { id: "scenes", labelKey: "settings:subnav.models.scenes" },
    ],
  },
  {
    id: "network",
    labelKey: "settings:nav.network",
    icon: Globe,
    children: [
      { id: "search", labelKey: "settings:subnav.network.search" },
      { id: "proxy", labelKey: "settings:subnav.network.proxy" },
      { id: "port", labelKey: "settings:subnav.network.port" },
    ],
  },
  {
    id: "extensions",
    labelKey: "settings:nav.extensions",
    icon: Blocks,
    children: [
      { id: "mcp", labelKey: "settings:subnav.extensions.mcp" },
      { id: "skills", labelKey: "settings:subnav.extensions.skills" },
      { id: "workspace", labelKey: "settings:subnav.extensions.workspace" },
      { id: "browser", labelKey: "settings:subnav.extensions.browser" },
      { id: "injection", labelKey: "settings:subnav.extensions.injection" },
      { id: "quick", labelKey: "settings:subnav.extensions.quick" },
      { id: "subagents", labelKey: "settings:subnav.extensions.subagents" },
      { id: "automation", labelKey: "settings:subnav.extensions.automation" },
      { id: "remote", labelKey: "settings:subnav.extensions.remote" },
    ],
  },
  {
    id: "personalization",
    labelKey: "settings:nav.personalization",
    icon: Palette,
    children: [
      { id: "appearance", labelKey: "settings:subnav.personalization.appearance" },
      { id: "shortcuts", labelKey: "settings:subnav.personalization.shortcuts" },
    ],
  },
  {
    id: "speech",
    labelKey: "settings:nav.speech",
    icon: Mic,
    children: [
      { id: "tts", labelKey: "settings:subnav.speech.tts" },
      { id: "asr", labelKey: "settings:subnav.speech.asr" },
    ],
  },
  { id: "memory", labelKey: "settings:nav.memory", icon: Brain },
  {
    id: "data",
    labelKey: "settings:nav.data",
    icon: Database,
    children: [
      { id: "backup", labelKey: "settings:subnav.data.backup" },
      { id: "server", labelKey: "settings:subnav.data.server" },
    ],
  },
  {
    id: "stats",
    labelKey: "settings:nav.stats",
    icon: ChartNoAxesColumn,
    children: [
      { id: "usage", labelKey: "settings:subnav.stats.usage" },
      { id: "logs", labelKey: "settings:subnav.stats.logs" },
    ],
  },
  { id: "donate", labelKey: "settings:nav.donate", icon: Heart },
  { id: "about", labelKey: "settings:nav.about", icon: Info },
] as const satisfies readonly SettingsNavItem[];

type NavEntry = (typeof SETTINGS_NAV)[number];

/**
 * Union of top-level section ids derived from the table. Keep `as const` so ids do not widen
 * to `string` and break exhaustiveness checks in the page registry.
 */
export type SettingsTabId = NavEntry["id"];

/**
 * Page key: `section/sub` when a section has children, or `section` otherwise. Used as keys
 * in the component registry so missing pages fail typecheck.
 */
export type SettingsPageKey = NavEntry extends infer E
  ? E extends { readonly id: infer P extends string; readonly children: readonly { readonly id: infer S extends string }[] }
    ? `${P}/${S}`
    : E extends { readonly id: infer P extends string }
      ? P
      : never
  : never;

/** Top-level section paired with its active sub-section (always null if none). */
export interface SettingsLocation {
  section: SettingsTabId;
  sub: string | null;
}

/** Runtime type guard narrowing an arbitrary string (e.g. URL param) to SettingsTabId. */
export function isSettingsTabId(value: string): value is SettingsTabId {
  return SETTINGS_NAV.some((item) => item.id === value);
}

export function settingsNavItem(section: SettingsTabId): NavEntry {
  // Type guarantees `section` is in the table, so `find` always matches.
  return SETTINGS_NAV.find((item) => item.id === section)!;
}

export function settingsSubItems(section: SettingsTabId): readonly SettingsSubItem[] {
  const item = settingsNavItem(section);
  return "children" in item ? item.children : [];
}

/** Return `candidate` if it belongs to `section`, otherwise the first child (or null if none). */
export function resolveSettingsSub(section: SettingsTabId, candidate: string | null | undefined): string | null {
  const subs = settingsSubItems(section);
  if (subs.length === 0) return null;
  return subs.some((sub) => sub.id === candidate) ? candidate! : subs[0].id;
}

export function settingsPageKey(section: SettingsTabId, sub: string | null): SettingsPageKey {
  const resolved = resolveSettingsSub(section, sub);
  return (resolved ? `${section}/${resolved}` : section) as SettingsPageKey;
}

/**
 * Legacy top-level section id redirects for bookmarked URLs and external ?section= links.
 * Internal links should always specify explicit `sub` rather than relying on this table.
 */
const LEGACY_SECTIONS: Record<string, SettingsLocation> = {
  providers: { section: "models", sub: "providers" },
  search: { section: "network", sub: "search" },
  proxy: { section: "network", sub: "proxy" },
  logs: { section: "stats", sub: "logs" },
};

/** Legacy `mcp` section used a `tab` param; maps it to the corresponding new sub-section. */
const LEGACY_MCP_TABS: Record<string, string> = {
  mcp: "mcp",
  skills: "skills",
  quick: "quick",
  mode: "injection",
  lorebook: "injection",
};

/**
 * Parse `?section=&sub=`. Returns null if section is missing/unknown; returns null `sub`
 * when unspecified or invalid for that section so the caller can fill in a default.
 */
export function resolveSettingsLocation(search: string): SettingsLocation | null {
  const params = new URLSearchParams(search);
  const section = params.get("section");
  if (!section) return null;
  const sub = params.get("sub");
  if (isSettingsTabId(section)) {
    const valid = settingsSubItems(section).some((item) => item.id === sub);
    return { section, sub: valid ? sub : null };
  }
  if (section === "mcp") {
    return { section: "extensions", sub: LEGACY_MCP_TABS[params.get("tab") ?? ""] ?? null };
  }
  return LEGACY_SECTIONS[section] ?? null;
}
