// Maps settings page keys to React page components (split from settings-nav.ts to keep nav zero-UI).
//
// Typed as `Record<SettingsPageKey, ...>` so missing components fail at typecheck time.
import * as React from "react";
import { toast } from "sonner";
import { useTranslation } from "react-i18next";

import { AboutSection, DonateSection } from "~/components/settings/about";
import { AssistantsSection } from "~/components/settings/assistants";
import { BackupSection } from "~/components/settings/data/backup";
import { WebServiceSection } from "~/components/settings/data/web-service";
import { DefaultModelsSection } from "~/components/settings/default-models";
import { McpSection } from "~/components/settings/extensions/mcp";
import { WorkspaceSection } from "~/components/settings/extensions/workspace";
import { BrowserSection } from "~/components/settings/extensions/browser";
import { PromptInjectionSection } from "~/components/settings/extensions/injection";
import { QuickMessagesSection } from "~/components/settings/extensions/quick-messages";
import { SkillsSection } from "~/components/settings/extensions/skills";
import { SubAgentsSection } from "~/components/settings/extensions/subagents";
import { AutomationSection } from "~/components/settings/extensions/automation";
import { RemoteSection } from "~/components/settings/extensions/remote";
import { AppSection, AppearanceSection, ProfileSection, ShortcutsSection } from "~/components/settings/general";
import { LogsSection, type RequestLog } from "~/components/settings/logs";
import { PortRequestSection, ProxySection } from "~/components/settings/proxy";
import { ProvidersSection } from "~/components/settings/providers";
import { SearchSection } from "~/components/settings/search";
import { AsrSection, TtsSection } from "~/components/settings/speech";
import { StatsSection, type StatsPayload } from "~/components/settings/stats";
import { MemorySection } from "~/components/memory/memory-section";
import api from "~/services/api";
import type { Settings } from "~/types";

import type { SettingsPageKey } from "./settings-nav";

/** Unified props passed to every settings page component. */
export interface SettingsSectionProps {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}

// Stats page fetches its own data regardless of modal vs full-page shell.
function StatsSectionHost() {
  const [stats, setStats] = React.useState<StatsPayload | null>(null);
  React.useEffect(() => {
    api
      .get<StatsPayload>("stats")
      .then(setStats)
      .catch((error: Error) => toast.error(error.message));
  }, []);
  return <StatsSection stats={stats} />;
}

// Logs page fetches its own data; confirmation is handled inside LogsSection.clearVisible().
function LogsSectionHost() {
  const { t } = useTranslation();
  const [logs, setLogs] = React.useState<RequestLog[]>([]);
  React.useEffect(() => {
    api
      .get<RequestLog[]>("logs")
      .then(setLogs)
      .catch((error: Error) => toast.error(error.message));
  }, []);
  const clearLogs = React.useCallback(async () => {
    try {
      await api.delete("logs");
      setLogs([]);
      toast.success(t("settings:logs.cleared"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [t]);
  return <LogsSection logs={logs} onClear={clearLogs} />;
}

/** Helper for pages that take no props. */
function DonateSectionHost() {
  return <DonateSection />;
}
function AboutSectionHost() {
  return <AboutSection />;
}

export const SETTINGS_PAGES: Record<SettingsPageKey, React.ComponentType<SettingsSectionProps>> = {
  "general/profile": ProfileSection,
  "general/app": AppSection,
  assistants: AssistantsSection,
  "models/providers": ProvidersSection,
  "models/scenes": DefaultModelsSection,
  "network/search": SearchSection,
  "network/proxy": ProxySection,
  "network/port": PortRequestSection,
  "extensions/mcp": McpSection,
  "extensions/skills": SkillsSection,
  "extensions/workspace": WorkspaceSection,
  "extensions/browser": BrowserSection,
  "extensions/injection": PromptInjectionSection,
  "extensions/quick": QuickMessagesSection,
  "extensions/subagents": SubAgentsSection,
  "extensions/automation": AutomationSection,
  "extensions/remote": RemoteSection,
  "personalization/appearance": AppearanceSection,
  "personalization/shortcuts": ShortcutsSection,
  "speech/tts": TtsSection,
  "speech/asr": AsrSection,
  memory: MemorySection,
  "data/backup": BackupSection,
  "data/server": WebServiceSection,
  "stats/usage": StatsSectionHost,
  "stats/logs": LogsSectionHost,
  donate: DonateSectionHost,
  about: AboutSectionHost,
};

/**
 * Pages using independent two-column scrolling (SettingsSplit scroll mode).
 * Host shell switches these containers from min-h-full to h-full so split scroll chains work.
 */
export const SETTINGS_DOCKED_PAGES: ReadonlySet<SettingsPageKey> = new Set([
  "assistants",
  "models/providers",
  "network/search",
  "extensions/mcp",
  "extensions/skills",
  "extensions/injection",
  "extensions/quick",
  "speech/asr",
]);
