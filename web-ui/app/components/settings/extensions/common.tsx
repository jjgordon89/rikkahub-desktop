// components/settings/extensions/common.tsx — Shared components for extension settings pages
// (list/detail shell, target-assistant selector/toggle, and settings helpers).

import * as React from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import { setBindingAssistant, useExtensionBindingStore } from "~/stores/extension-binding-store";
import type { AssistantProfile, Settings } from "~/types";
import {
  type SettingsAddMenuItem,
  type SettingsRowAction,
  SettingsEmpty,
  SettingsListAddButton,
  SettingsListRow,
  SettingsSplit,
} from "~/components/settings/shared";

export type SectionProps = { settings: Settings; onSettings: (settings: Settings) => void };

/**
 * Shared target-assistant selection across Skills, Prompt Injections, and Quick Messages.
 * Defaults to the current chat assistant without writing back; returns null if the assistant list is empty.
 */
export function useBindingAssistant(settings: Settings): AssistantProfile | null {
  const stored = useExtensionBindingStore((state) => state.assistantId);
  const assistants = Array.isArray(settings.assistants) ? settings.assistants : [];
  return (
    assistants.find((item) => item.id === stored) ??
    assistants.find((item) => item.id === settings.assistantId) ??
    assistants[0] ??
    null
  );
}

/** Compact ghost-pill dropdown for selecting the target assistant. */
export function BindingAssistantSelect({
  settings,
  assistant,
  stretch = false,
  className,
}: {
  settings: Settings;
  assistant: AssistantProfile;
  stretch?: boolean;
  className?: string;
}) {
  const { t } = useTranslation();
  return (
    <Select value={assistant.id} onValueChange={setBindingAssistant}>
      <SelectTrigger
        size="sm"
        aria-label={t("settings:mcp.binding_assistant")}
        title={t("settings:mcp.binding_assistant_desc")}
        className={cn(
          "max-w-full gap-1 rounded-[var(--ds-radius-pill)] bg-transparent px-2.5 text-xs font-medium text-[var(--ds-brand-primary)] shadow-none transition-colors duration-(--ds-duration-fast) ease-(--ds-ease-swift) hover:bg-[var(--ds-on-surface)] hover:shadow-none focus-visible:shadow-[var(--ds-input-shadow-focus)] [&_svg:not([class*='text-'])]:text-[var(--ds-brand-primary)]",
          stretch && "w-full justify-between",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-1">
          <span className="shrink-0 text-[var(--ds-text-secondary)]">{t("settings:mcp.binding_assistant")}</span>
          <span className="min-w-0 truncate">
            <SelectValue />
          </span>
        </span>
      </SelectTrigger>
      <SelectContent>
        {settings.assistants.map((item) => (
          <SelectItem key={item.id} value={item.id}>
            {item.name || t("settings:assistants.default_name")}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Full-width toolbar for Prompt Injections: segmented switcher + target-assistant selector. */
export function BindingAssistantToolbar({
  settings,
  assistant,
  leading,
}: {
  settings: Settings;
  assistant: AssistantProfile;
  leading?: React.ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
      <div className="min-w-0">{leading}</div>
      <BindingAssistantSelect settings={settings} assistant={assistant} />
    </div>
  );
}

export function NoAssistantsState() {
  const { t } = useTranslation();
  return (
    <SettingsEmpty size="md">
      {t("settings:mcp.no_assistants")}
    </SettingsEmpty>
  );
}

/** Labeled switch in detail headers (clickable label toggles the switch). */
export function LabeledSwitch({
  label,
  checked,
  onCheckedChange,
  disabled,
}: {
  label: React.ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const id = React.useId();
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-sm text-[var(--ds-text-secondary)]">
        {label}
      </label>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  );
}

/** "Enable for this assistant" toggle bound to the selected target assistant. */
export function BindingSwitch({
  checked,
  onCheckedChange,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <LabeledSwitch
      label={t("settings:mcp.enable_for_assistant")}
      checked={checked}
      disabled={disabled}
      onCheckedChange={onCheckedChange}
    />
  );
}

export async function pullSettings(onSettings: (settings: Settings) => void) {
  const next = await api.get<Settings>("settings");
  onSettings(next);
  return next;
}

/** Card expand/collapse chevron indicator. */
export function ExpandChevron({ expanded }: { expanded: boolean }) {
  return (
    <ChevronDown
      aria-hidden
      className={cn(
        "size-4 text-[var(--ds-icon)] transition-transform duration-(--ds-duration-fast) ease-(--ds-ease-swift) motion-reduce:transition-none",
        expanded && "rotate-180",
      )}
    />
  );
}

export function EditorShell({
  items,
  selectedId,
  emptyLabel,
  onSelect,
  onMove,
  titleOf,
  renderItem,
  onCreate,
  createMenu,
  listHeader,
  rowMenuOf,
  children,
}: {
  items: Array<Record<string, unknown>>;
  selectedId: string;
  emptyLabel: string;
  onSelect: (id: string) => void;
  onMove?: (from: number, to: number) => void | Promise<void>;
  titleOf: (item: Record<string, unknown>) => string;
  renderItem?: (item: Record<string, unknown>) => React.ReactNode;
  /** Single create action (mutually exclusive with createMenu). */
  onCreate?: () => void | Promise<void>;
  /** Dropdown menu when creating supports multiple sources/types. */
  createMenu?: readonly SettingsAddMenuItem[];
  /** Header above the left list (e.g. target-assistant selector). */
  listHeader?: React.ReactNode;
  /** Optional per-row context/hover "..." menu actions. */
  rowMenuOf?: (item: Record<string, unknown>) => readonly SettingsRowAction[] | undefined;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  return (
    // Independent scrolling for left list and right detail panes (stacks on narrow viewports).
    <SettingsSplit
      scroll
      list={
      <div>
        {createMenu ? (
          <SettingsListAddButton label={t("settings:mcp.add_new")} items={createMenu} />
        ) : (
          <SettingsListAddButton label={t("settings:mcp.add_new")} onClick={() => void onCreate?.()} />
        )}
        {listHeader}
        <div className="space-y-1">
          {items.length === 0 ? (
            <SettingsEmpty size="md">
              {emptyLabel}
            </SettingsEmpty>
          ) : null}
          {items.map((item, index) => {
            const rowKey = String(item.id ?? item.name);
            return (
              <SettingsListRow
                key={rowKey}
                id={rowKey}
                index={index}
                active={rowKey === selectedId}
                onSelect={() => onSelect(rowKey)}
                onMove={onMove ? (from, to) => void onMove(from, to) : undefined}
                actions={rowMenuOf?.(item)}
              >
                {renderItem ? (
                  renderItem(item)
                ) : (
                  <div className="truncate text-left">{titleOf(item)}</div>
                )}
              </SettingsListRow>
            );
          })}
        </div>
      </div>
      }
    >
      {children}
    </SettingsSplit>
  );
}
