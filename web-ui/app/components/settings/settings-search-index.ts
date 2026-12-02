// Settings search index and scoring. Pure data + pure functions, no React/component imports so tests can inject t directly.
//
// Granularity = full coverage: one entry per page (derived from SETTINGS_NAV) + every static setting row.
// tests/settings-search-index.test.ts scans component source to enforce registration (exclusions live in NOT_SEARCHABLE).
// Excluded: user data (providers, assistants, etc.) and catalog-driven dynamic fields (speech service fields).
//
// Navigation: selecting a result opens the page, then scrolls to and highlights the row by title (settings-search.tsx).
// Shares the same i18n key as the page so copy changes never break lookup; switches tabKey or expands advanced sections as needed.
// Rows on list/detail pages (providers/assistants) target the currently selected item's detail pane.
import { SETTINGS_NAV, settingsSubItems, type SettingsPageKey, type SettingsTabId } from "./settings-nav";

export interface SettingsSearchEntry {
  readonly section: SettingsTabId;
  /** Required for sections with subsections; must belong to that section (enforced by tests). */
  readonly sub?: string;
  /** Title i18n key (reuses the page's key). Mutually exclusive with label. */
  readonly titleKey?: string;
  /** Untranslated proper-noun title (Base URL / API Key / SKILL.md), literal on the page too. */
  readonly label?: string;
  /** Comma-separated synonyms (`settings:nav_search.keywords.<name>`): terms users search that aren't in the title. */
  readonly keywordsKey?: string;
  /** Inside the page's collapsible Advanced section: appends breadcrumb suffix and auto-expands on jump. */
  readonly advanced?: boolean;
  /** Under an in-page SegmentedTabs tab: i18n key of the tab label to switch to before locating. */
  readonly tabKey?: string;
  /** Page-level entry: navigates to the page itself without scrolling to a row. */
  readonly page?: boolean;
}

type Translate = (key: string) => string;

type RowOptions = { advanced?: boolean; keywords?: string; tab?: string };

function locate(page: SettingsPageKey): Pick<SettingsSearchEntry, "section" | "sub"> {
  const [section, sub] = page.split("/") as [SettingsTabId, string | undefined];
  return sub ? { section, sub } : { section };
}

function keywordsKey(name: string | undefined): string | undefined {
  return name ? `settings:nav_search.keywords.${name}` : undefined;
}

/** Standard setting row: titleKey omits the `settings:` prefix. */
function row(page: SettingsPageKey, titleKey: string, options: RowOptions = {}): SettingsSearchEntry {
  return {
    ...locate(page),
    titleKey: `settings:${titleKey}`,
    keywordsKey: keywordsKey(options.keywords),
    advanced: options.advanced,
    tabKey: options.tab,
  };
}

function literal(page: SettingsPageKey, label: string, options: RowOptions = {}): SettingsSearchEntry {
  return { ...locate(page), label, keywordsKey: keywordsKey(options.keywords), advanced: options.advanced };
}

/** Synonyms for page-level entries (page key -> keywords name). */
const PAGE_KEYWORDS: Partial<Record<SettingsPageKey, string>> = {
  assistants: "assistants",
  "models/providers": "providers",
  "network/search": "web_search",
  "network/proxy": "proxy",
  "extensions/mcp": "mcp",
  "extensions/skills": "skills",
  "extensions/injection": "injection",
  "extensions/quick": "quick",
  "extensions/subagents": "subagents",
  "extensions/automation": "automation",
  "personalization/appearance": "appearance",
  "personalization/shortcuts": "shortcuts",
  "speech/tts": "tts",
  "speech/asr": "asr",
  memory: "memory",
  "data/backup": "backup",
  "data/server": "web_service",
  "stats/logs": "logs",
  donate: "donate",
};

const PAGE_ENTRIES: readonly SettingsSearchEntry[] = SETTINGS_NAV.flatMap((item): SettingsSearchEntry[] => {
  const subs = settingsSubItems(item.id);
  if (subs.length === 0) {
    return [{ section: item.id, titleKey: item.labelKey, page: true, keywordsKey: keywordsKey(PAGE_KEYWORDS[item.id as SettingsPageKey]) }];
  }
  return subs.map((sub) => ({
    section: item.id,
    sub: sub.id,
    titleKey: sub.labelKey,
    page: true,
    keywordsKey: keywordsKey(PAGE_KEYWORDS[`${item.id}/${sub.id}` as SettingsPageKey]),
  }));
});

const ADV = { advanced: true } as const;
const MODE_TAB = "settings:mcp.tab.mode";
const LOREBOOK_TAB = "settings:mcp.tab.lorebook";

const ROW_ENTRIES: readonly SettingsSearchEntry[] = [
  // General
  row("general/profile", "general.avatar"),
  row("general/profile", "general.nickname", { keywords: "nickname" }),
  row("general/app", "general.display_title"),
  row("general/app", "general.opt.show_user_avatar"),
  row("general/app", "general.opt.show_model_name"),
  row("general/app", "general.opt.show_model_icon"),
  row("general/app", "general.opt.show_assistant_bubble"),
  row("general/app", "general.opt.show_token_usage"),
  row("general/app", "general.opt.auto_scroll"),
  row("general/app", "general.shell_title", { keywords: "shell" }),
  row("general/app", "general.shell_path"),
  row("general/app", "general.analytics_title", { keywords: "analytics" }),
  row("general/app", "general.analytics", { keywords: "analytics" }),
  row("general/app", "general.tray_title"),
  row("general/app", "general.minimize_to_tray", { keywords: "tray" }),

  // Assistants
  row("assistants", "assistants.basic_title"),
  row("assistants", "assistants.system_prompt", { keywords: "system_prompt" }),
  row("assistants", "assistants.switches_title"),
  row("assistants", "assistants.opt.use_avatar"),
  row("assistants", "assistants.opt.stream_output"),
  row("assistants", "assistants.opt.time_reminder", ADV),
  row("assistants", "assistants.opt.allow_conv_prompt", ADV),
  row("assistants", "assistants.opt.allow_conv_injection", ADV),
  row("assistants", "assistants.opt.recent_chats", ADV),
  row("assistants", "assistants.local_tools_title", ADV),
  row("assistants", "assistants.tools.time_info.title", ADV),
  row("assistants", "assistants.tools.clipboard.title", ADV),
  row("assistants", "assistants.tools.ask_user.title", ADV),
  row("assistants", "assistants.request_params_title", ADV),
  row("assistants", "assistants.temperature", ADV),
  row("assistants", "assistants.top_p", ADV),
  row("assistants", "assistants.max_tokens", { advanced: true, keywords: "max_tokens" }),
  row("assistants", "assistants.context_message_size", { advanced: true, keywords: "context_size" }),
  row("assistants", "assistants.content_title", ADV),
  row("assistants", "assistants.message_template_title", ADV),
  row("assistants", "assistants.preset_messages_title", ADV),
  row("assistants", "assistants.regex_title", ADV),
  row("assistants", "assistants.custom_request_title", ADV),
  row("assistants", "assistants.headers", ADV),
  row("assistants", "assistants.bodies", ADV),

  // Models > Providers
  row("models/providers", "providers.connection_title"),
  row("models/providers", "providers.type"),
  literal("models/providers", "Base URL", { keywords: "base_url" }),
  literal("models/providers", "API Key", { keywords: "api_key" }),
  row("models/providers", "providers.get_key_title"),
  row("models/providers", "providers.models_title"),
  row("models/providers", "providers.fetch_models"),
  row("models/providers", "providers.test_title"),
  row("models/providers", "providers.test_model"),
  row("models/providers", "providers.chat_completions_path_label", ADV),
  row("models/providers", "providers.responses_path_label", ADV),
  row("models/providers", "providers.history_reasoning_title", ADV),
  row("models/providers", "providers.prompt_cache_key_title", ADV),
  row("models/providers", "providers.interactions_title", ADV),
  row("models/providers", "providers.custom_headers_title", ADV),
  row("models/providers", "providers.prompt_cache_title", ADV),
  row("models/providers", "providers.cache_ttl", ADV),
  row("models/providers", "providers.balance_title", { advanced: true, keywords: "balance" }),
  row("models/providers", "providers.balance_api_path", ADV),
  row("models/providers", "providers.balance_result_path", ADV),

  // Models > Default Models
  row("models/scenes", "models.feature.chat.title"),
  row("models/scenes", "models.feature.optimize.title"),
  row("models/scenes", "models.feature.fast.title", { keywords: "fast_model" }),
  row("models/scenes", "models.feature.translate.title"),
  row("models/scenes", "models.feature.compress.title"),
  row("models/scenes", "models.feature.ocr.title"),
  row("models/scenes", "models.feature.image.title"),

  // Network
  row("network/search", "search.type"),
  literal("network/search", "API Key", { keywords: "api_key" }),
  row("network/search", "search.field.engines"),
  row("network/search", "search.field.language"),
  row("network/search", "search.field.username"),
  row("network/search", "search.field.password"),
  row("network/search", "search.field.search_script"),
  row("network/search", "search.field.scrape_script"),
  row("network/search", "search.request_url", ADV),
  row("network/search", "search.depth", ADV),
  row("network/search", "search.result_count", ADV),
  row("network/proxy", "proxy.http_title"),
  row("network/proxy", "proxy.mode", { keywords: "proxy" }),
  row("network/proxy", "proxy.current"),
  row("network/proxy", "proxy.address"),
  row("network/proxy", "proxy.bypass_rules", { keywords: "bypass" }),
  row("network/proxy", "proxy.test"),
  row("network/port", "proxy.port_title", { keywords: "port" }),
  row("network/port", "proxy.port_number"),
  row("network/port", "proxy.ua_title", { keywords: "user_agent" }),
  row("network/port", "proxy.ua_label"),

  // Extensions
  row("extensions/mcp", "mcp.connection_title"),
  row("extensions/mcp", "mcp.transport"),
  row("extensions/mcp", "mcp.server.url"),
  row("extensions/mcp", "mcp.oauth.title"),
  row("extensions/mcp", "mcp.server.tools_title"),
  row("extensions/mcp", "mcp.server.headers", ADV),
  literal("extensions/skills", "SKILL.md"),
  row("extensions/skills", "mcp.file_list", ADV),
  row("extensions/injection", "mcp.tab.mode", { tab: MODE_TAB }),
  row("extensions/injection", "mcp.tab.lorebook", { keywords: "lorebook", tab: LOREBOOK_TAB }),
  row("extensions/injection", "mcp.position", { tab: MODE_TAB }),
  row("extensions/injection", "mcp.role", { tab: MODE_TAB }),
  row("extensions/injection", "mcp.inject_depth", { tab: MODE_TAB }),
  row("extensions/injection", "mcp.inject_content", { tab: MODE_TAB }),
  row("extensions/injection", "mcp.priority", { advanced: true, tab: MODE_TAB }),
  row("extensions/injection", "mcp.lorebook.enable", { advanced: true, tab: LOREBOOK_TAB }),
  row("extensions/subagents", "subagents.general_title"),
  row("extensions/subagents", "subagents.name_label"),
  row("extensions/subagents", "subagents.desc_label"),
  row("extensions/subagents", "subagents.model_label"),
  row("extensions/subagents", "subagents.enabled_label"),
  row("extensions/subagents", "subagents.system_prompt_label"),
  row("extensions/subagents", "subagents.capabilities_title"),
  row("extensions/automation", "automation.general_title"),
  row("extensions/automation", "automation.name_label"),
  row("extensions/automation", "automation.desc_label"),
  row("extensions/automation", "automation.mode_label"),
  row("extensions/automation", "automation.schedule_type_label"),
  row("extensions/automation", "automation.cron_label"),
  row("extensions/automation", "automation.enabled_label"),
  row("extensions/automation", "automation.prompt_title"),
  row("extensions/remote", "remote.general_title"),
  row("extensions/remote", "remote.bot_token_label"),
  row("extensions/remote", "remote.bot_status_label"),
  row("extensions/remote", "remote.allowed_chats_label"),
  row("extensions/remote", "remote.enabled_label"),
  row("extensions/remote", "remote.ssh_title"),
  row("extensions/remote", "remote.ssh_label_label"),
  row("extensions/remote", "remote.ssh_host_label"),
  row("extensions/remote", "remote.ssh_user_label"),
  literal("extensions/workspace", "Shell Access & Execution"),
  literal("extensions/workspace", "Multi-Tier Sandboxing"),
  literal("extensions/workspace", "Configured Workspaces"),
  literal("extensions/browser", "CDP Headless Web Driver"),
  literal("extensions/browser", "Agent Browser Tools"),

  // Appearance
  row("personalization/appearance", "general.font_title"),
  row("personalization/appearance", "general.ui_font"),
  row("personalization/appearance", "general.chat_font"),
  row("personalization/appearance", "general.ui_font_size", { keywords: "font_size" }),
  row("personalization/shortcuts", "general.opt.send_on_enter", { keywords: "send_on_enter" }),
  row("personalization/shortcuts", "hotkeys.actions.newConversation"),
  row("personalization/shortcuts", "hotkeys.actions.prevConversation"),
  row("personalization/shortcuts", "hotkeys.actions.nextConversation"),
  row("personalization/shortcuts", "hotkeys.actions.renameConversation"),
  row("personalization/shortcuts", "hotkeys.actions.searchConversations"),
  row("personalization/shortcuts", "hotkeys.actions.openSettings"),
  row("personalization/shortcuts", "hotkeys.actions.openImageGeneration"),
  row("personalization/shortcuts", "hotkeys.actions.zoomInOut"),

  // Speech
  row("speech/tts", "speech.read_filter_title"),
  row("speech/tts", "speech.only_read_quoted"),
  row("speech/tts", "speech.skip_brackets"),
  row("speech/tts", "speech.test", { keywords: "tts_test" }),

  // Memory
  row("memory", "memory.write_strategy_title"),
  row("memory", "memory.global_agents_title", { keywords: "global_agents" }),
  row("memory", "memory.global_title"),
  row("memory", "memory.global_enable"),
  row("memory", "memory.assistant_title"),

  // Data
  row("data/backup", "data.backup_title"),
  row("data/backup", "data.export_backup"),
  row("data/backup", "data.import_backup", { keywords: "import_backup" }),
  row("data/backup", "data.webdav_title", { keywords: "webdav" }),
  row("data/backup", "data.server_url"),
  row("data/backup", "data.backup_path"),
  row("data/backup", "data.username"),
  row("data/backup", "data.password"),
  row("data/backup", "data.s3_title", { keywords: "s3" }),
  row("data/backup", "data.endpoint_label"),
  row("data/backup", "data.s3.region"),
  row("data/backup", "data.s3.bucket"),
  row("data/backup", "data.s3.access_key_id"),
  row("data/backup", "data.s3.secret_access_key"),
  row("data/backup", "data.s3.path_style"),
  row("data/server", "data.web_password_title", { keywords: "web_password" }),

  // Stats & Logs / About
  row("stats/usage", "stats.heatmap"),
  row("stats/usage", "stats.model_usage"),
  row("stats/usage", "stats.request_groups"),
  row("stats/usage", "stats.provider_requests"),
  row("stats/logs", "logs.clear"),
  row("about", "about.version"),
  row("about", "about.check_update", { keywords: "update" }),
];

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [...PAGE_ENTRIES, ...ROW_ENTRIES];

export interface SettingsSearchResult {
  readonly entry: SettingsSearchEntry;
  /** Title text shared by result rows and page lookup. */
  readonly title: string;
  /** "Section > Subsection"; row entries append "· Advanced". Empty for top-level pages without subsections. */
  readonly breadcrumb: string;
  readonly score: number;
}

export function settingsSearchTitle(entry: SettingsSearchEntry, t: Translate): string {
  return entry.label ?? t(entry.titleKey!);
}

function breadcrumbOf(entry: SettingsSearchEntry, t: Translate): string {
  // Top-level page without subsections: title already equals section name, so breadcrumb is redundant.
  if (entry.page && !entry.sub) return "";
  const nav = SETTINGS_NAV.find((item) => item.id === entry.section)!;
  const parts = [t(nav.labelKey)];
  if (!entry.page && entry.sub) {
    const sub = settingsSubItems(entry.section).find((item) => item.id === entry.sub);
    if (sub) parts.push(t(sub.labelKey));
  }
  const trail = parts.join(" › ");
  return entry.advanced ? `${trail} · ${t("settings:nav_search.advanced_suffix")}` : trail;
}

/**
 * Scoring: exact title 4 > title prefix 3 > title substring 2 > breadcrumb 1 > keyword 0.5; 0 omitted.
 * Ties preserve index order (pages first, then rows in page order). Empty query returns [].
 */
export function searchSettings(query: string, t: Translate): SettingsSearchResult[] {
  const q = query.trim().toLocaleLowerCase();
  if (!q) return [];
  const scored: SettingsSearchResult[] = [];
  for (const entry of SETTINGS_SEARCH_INDEX) {
    const title = settingsSearchTitle(entry, t);
    const breadcrumb = breadcrumbOf(entry, t);
    const lowerTitle = title.toLocaleLowerCase();
    let score = 0;
    if (lowerTitle === q) score = 4;
    else if (lowerTitle.startsWith(q)) score = 3;
    else if (lowerTitle.includes(q)) score = 2;
    else if (breadcrumb.toLocaleLowerCase().includes(q)) score = 1;
    else if (entry.keywordsKey) {
      const keywords = t(entry.keywordsKey)
        .split(/[,，]/)
        .map((word) => word.trim().toLocaleLowerCase())
        .filter(Boolean);
      if (keywords.some((word) => word.includes(q))) score = 0.5;
    }
    if (score > 0) scored.push({ entry, title, breadcrumb, score });
  }
  // Array.prototype.sort is stable: ties preserve index order.
  return scored.sort((a, b) => b.score - a.score);
}
