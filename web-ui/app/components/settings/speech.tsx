// components/settings/speech.tsx — Speech > TTS / ASR settings pages (config & preview).
// Per-service fields are declared in speech-catalog and rendered by speech-fields.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, Square, Volume2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { StatusBadge } from "~/components/ui/status-badge";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { getAudioPlaybackKey, playAudio, stopAudio, useAudioPlaybackKey } from "~/lib/global-audio";
import { copyItemName } from "~/lib/copy-name";
import { createId } from "~/lib/id";
import { patchDisplay } from "~/lib/settings-patch";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import type { AsrProviderProfile, AsrProviderType, Settings, TtsProviderProfile, TtsProviderType } from "~/types";
import {
  clone,
  copyRowAction,
  deleteRowAction,
  moveItem,
  SettingsAdvancedSection,
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsEmpty,
  SettingsGroup,
  SettingsListAddButton,
  SettingsListRow,
  SettingsRows,
  SettingsSplit,
  SettingsStack,
  SettingsSwitchRow,
} from "~/components/settings/shared";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import {
  ASR_TYPES,
  asrFields,
  asrSpec,
  createAsrProvider,
  createTtsProvider,
  hasCustomizedAdvanced,
  TTS_TYPES,
  ttsFields,
  ttsSpec,
} from "~/components/settings/speech-catalog";
import { SpeechFields } from "~/components/settings/speech-fields";

// Playback key prefix for settings preview; used on unmount to stop only this page's preview.
const TTS_TEST_KEY_PREFIX = "__tts-test__";

type Draft = Record<string, unknown>;

function useTtsTypeLabel() {
  const { t } = useTranslation();
  return (type: string) => {
    const spec = ttsSpec(type);
    return spec?.labelKey ? t(spec.labelKey) : (spec?.label ?? type);
  };
}

function asrTypeLabel(type: string) {
  return asrSpec(type)?.label ?? type;
}

/** Single service list row: name + type, with checkmark if active. */
function ProviderListItem({ name, typeLabel, current }: { name: string; typeLabel: string; current: boolean }) {
  const { t } = useTranslation();
  return (
    <span className="flex min-w-0 items-center justify-between gap-3 text-left">
      <span className="min-w-0">
        <span className="block truncate font-medium">{name}</span>
        <span className="block truncate text-xs text-[var(--ds-text-secondary)]">{typeLabel}</span>
      </span>
      {current ? (
        <Check className="size-4 shrink-0 text-primary" aria-label={t("settings:speech.selected")} />
      ) : null}
    </span>
  );
}

/** Active badge vs 'Set as active' button. */
// Active is a status badge, not an action.
function SetCurrentButton({ current, onSelect }: { current: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  if (current) return <StatusBadge tone="success">{t("settings:speech.in_use")}</StatusBadge>;
  return (
    <Button size="compact" variant="tertiary" onClick={onSelect}>
      {t("settings:speech.set_current")}
    </Button>
  );
}

function EmptyDetail({ text }: { text: string }) {
  return (
    <SettingsEmpty size="md">
      {text}
    </SettingsEmpty>
  );
}

/** Speech > Text-to-Speech: TTS provider list/detail + reading filters. */
export function TtsSection({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const providers = settings.ttsProviders ?? [];
  const [selectedId, setSelectedId] = React.useState(
    settings.selectedTTSProviderId ?? providers[0]?.id ?? "",
  );
  const selected = providers.find((provider) => provider.id === selectedId) ?? providers[0];
  const [draft, setDraft] = React.useState<TtsProviderProfile | null>(
    selected ? clone(selected) : null,
  );
  // R8-2: debounced autosave via shared hook (preserves keystrokes during save window).
  
  
  
  const autosave = useAutosaveDraft(
    async () => {
      if (!draft) return;
      await saveProvider(draft);
    },
    { onSaveError: (error) => toast.error((error as Error).message) },
  );

  // providersRef: only reload form when selectedId changes; depending on providers would overwrite
  // in-flight keystrokes on every autosave -> onSettings round-trip (R8-2).
  
  const providersRef = React.useRef(providers);
  providersRef.current = providers;
  React.useEffect(() => {
    const next = providersRef.current.find((provider) => provider.id === selectedId) ?? providersRef.current[0];
    setDraft(next ? clone(next) : null);
    autosave.reset();
  }, [selectedId]);

  const saveProvider = React.useCallback(
    async (provider: TtsProviderProfile) => {
      const result = await api.post<{ provider: TtsProviderProfile }>(
        "settings/tts-provider/detail",
        provider,
      );
      const exists = providers.some((item) => item.id === result.provider.id);
      const ttsProviders = exists
        ? providers.map((item) => (item.id === result.provider.id ? result.provider : item))
        : [result.provider, ...providers];
      onSettings({
        ...settings,
        ttsProviders,
        selectedTTSProviderId: settings.selectedTTSProviderId ?? result.provider.id,
      });
      setSelectedId(result.provider.id);
    },
    [onSettings, providers, settings],
  );

  const patchDraft = React.useCallback(
    (patch: Partial<TtsProviderProfile>) => {
      autosave.markDirty();
      setDraft((current) => (current ? { ...current, ...patch } : current));
    },
    [autosave],
  );

  const addProvider = React.useCallback(
    async (type: TtsProviderType) => {
      await saveProvider(createTtsProvider(type));
    },
    [saveProvider],
  );

  const reorderProviders = React.useCallback(
    (from: number, to: number) => {
      const ttsProviders = moveItem(providers, from, to);
      onSettings({ ...settings, ttsProviders });
      void api
        .post("settings/tts-provider/reorder", { ids: ttsProviders.map((item) => item.id) })
        .catch((error: Error) => toast.error(error.message));
    },
    [onSettings, providers, settings],
  );

  // Reading filter toggles write directly to displaySetting (global, independent of provider autosave).
  
  const display = settings.displaySetting;

  const selectProvider = React.useCallback(
    async (providerId: string) => {
      setSelectedId(providerId);
      await api.post("settings/tts-provider/select", { id: providerId });
      onSettings({ ...settings, selectedTTSProviderId: providerId });
    },
    [onSettings, settings],
  );

  // Delete from list row menu by target id. System TTS cannot be deleted.
  const removeProviderById = React.useCallback(async (targetId: string) => {
    const target = providers.find((provider) => provider.id === targetId);
    if (!target || target.type === "system") return;
    // R8-1: confirm destructive delete
    if (!(await confirmDialog({ title: t("settings:speech.tts_delete_confirm", { name: String(target.name ?? "") }), danger: true }))) return;
    // Discard dirty edits and await in-flight save if deleting the currently edited item (F1).
    const removingActive = draft?.id === targetId;
    if (removingActive) await autosave.discard();
    await api.delete(`settings/tts-provider/${encodeURIComponent(targetId)}`);
    const ttsProviders = providers.filter((provider) => provider.id !== targetId);
    onSettings({
      ...settings,
      ttsProviders,
      selectedTTSProviderId:
        settings.selectedTTSProviderId === targetId
          ? (ttsProviders[0]?.id ?? null)
          : settings.selectedTTSProviderId,
    });
    // If deleting the selected row, select the next one; otherwise keep selection.
    if (removingActive) setSelectedId(ttsProviders[0]?.id ?? "");
  }, [draft?.id, onSettings, providers, settings, t, autosave]);

  // Test playback uses the global audio singleton with a synthetic key so the test button
  // can toggle (play vs stop) and so that starting the test stops any in-progress chat
  // message playback. The key embeds the draft id so multiple settings panels (if ever
  // mounted) don't collide.
  const testPlaybackKey = draft ? `${TTS_TEST_KEY_PREFIX}:${draft.id}` : TTS_TEST_KEY_PREFIX;
  const playingKey = useAudioPlaybackKey();
  const isTestPlaying = playingKey === testPlaybackKey;
  // Stop preview when leaving this page; discard in-flight synthesis if unmounted.
  // System TTS plays locally on server, so notify server to cancel it.
  
  const mountedRef = React.useRef(true);
  const systemTestRef = React.useRef(false);
  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (getAudioPlaybackKey()?.startsWith(TTS_TEST_KEY_PREFIX)) stopAudio();
      if (systemTestRef.current) {
        systemTestRef.current = false;
        // Best-effort: ignore if server already finished or exited.
        void api.post("tts/cancel").catch(() => undefined);
      }
    };
  }, []);

  const handleTest = React.useCallback(async () => {
    if (!draft) return;
    if (isTestPlaying) {
      stopAudio();
      return;
    }
    try {
      // The backend's `tts/speech` endpoint accepts a `providerId` override — this is
      // critical so the test fires against the provider being edited, not the globally
      // selected one (which may be a different provider entirely). The draft must be
      // already saved for this to work — autosave is debounced now, so flush any
      // pending edits before firing the test.
      await autosave.saveNow();
      const response = await api.postBlob("tts/speech", {
        text: t("settings:speech.test_text"),
        providerId: draft.id,
      });
      const contentType = response.headers.get("Content-Type") ?? "";
      if (contentType.includes("application/json")) {
        // System TTS path — Windows is speaking on-device; nothing for us to play.
        if (!mountedRef.current) {
          void api.post("tts/cancel").catch(() => undefined);
          return;
        }
        systemTestRef.current = true;
        toast.success(t("settings:speech.test_system_done"));
        return;
      }
      if (!mountedRef.current) return;
      const blob = await response.blob();
      if (!mountedRef.current) return;
      const url = URL.createObjectURL(blob);
      await playAudio(testPlaybackKey, url, url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:speech.test_failed"));
    }
  }, [draft, isTestPlaying, testPlaybackKey, t]);

  const typeLabel = useTtsTypeLabel();
  // Duplicate TTS provider (new id, 'Name (N)'). System TTS is not duplicable.
  const copyProviderById = React.useCallback(async (targetId: string) => {
    const target = providers.find((provider) => provider.id === targetId);
    if (!target || target.type === "system") return;
    const next: TtsProviderProfile = {
      ...clone(target),
      id: createId(),
      name: copyItemName(String(target.name ?? "") || typeLabel(target.type), new Set(providers.map((provider) => String(provider.name ?? "") || typeLabel(provider.type)))),
    };
    await saveProvider(next);
    toast.success(t("settings:speech.copied", { name: next.name }));
  }, [providers, saveProvider, t, typeLabel]);
  // Keep 'Advanced' expanded across provider switches; resets on page unmount.
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const fields = draft ? ttsFields(draft.type) : [];
  const patchFields = (patch: Draft) => patchDraft(patch as Partial<TtsProviderProfile>);

  return (
    <SettingsStack>
      {/* Reading filters apply globally across all TTS providers; placed above the two-column layout. */}
      <SettingsGroup title={t("settings:speech.read_filter_title")} description={t("settings:speech.read_filter_desc")}>
        <SettingsRows>
          <SettingsSwitchRow
            label={t("settings:speech.only_read_quoted")}
            description={t("settings:speech.only_read_quoted_desc")}
            checked={display.ttsOnlyReadQuoted === true}
            onCheckedChange={(checked) => patchDisplay({ ttsOnlyReadQuoted: checked })}
          />
          <SettingsSwitchRow
            label={t("settings:speech.skip_brackets")}
            description={t("settings:speech.skip_brackets_desc")}
            checked={display.ttsOnlyReadOutsideBrackets === true}
            onCheckedChange={(checked) => patchDisplay({ ttsOnlyReadOutsideBrackets: checked })}
          />
        </SettingsRows>
      </SettingsGroup>
      <SettingsSplit
        list={
          <div className="space-y-1">
            <SettingsListAddButton
              label={t("settings:speech.add_tts")}
              items={TTS_TYPES.map((type) => ({
                key: type,
                label: typeLabel(type),
                onSelect: () => void addProvider(type),
              }))}
            />
            {providers.map((provider, index) => (
              <SettingsListRow
                key={provider.id}
                id={provider.id}
                index={index}
                active={provider.id === selectedId}
                onSelect={() => setSelectedId(provider.id)}
                onMove={reorderProviders}
                actions={[
                  // System TTS cannot be duplicated or deleted.
                  ...(provider.type === "system"
                    ? []
                    : [
                        copyRowAction(() => copyProviderById(provider.id)),
                        deleteRowAction(() => removeProviderById(provider.id)),
                      ]),
                ]}
              >
                <ProviderListItem
                  name={provider.name}
                  typeLabel={typeLabel(provider.type)}
                  current={provider.id === settings.selectedTTSProviderId}
                />
              </SettingsListRow>
            ))}
            {providers.length === 0 ? (
              <div className="p-6 text-center text-sm text-[var(--ds-text-secondary)]">{t("settings:speech.tts_empty")}</div>
            ) : null}
          </div>
        }
      >
        {draft ? (
          <div className="@container">
            <SettingsStack>
              <SettingsDetailHeader
                title={draft.name}
                titlePlaceholder={typeLabel(draft.type)}
                titleLabel={t("settings:speech.name")}
                onTitleCommit={(name) => patchDraft({ name })}
                description={t("settings:speech.tts_detail_desc", { type: typeLabel(draft.type) })}
                action={
                  <>
                    <Button size="compact" variant="tertiary" onClick={() => void handleTest()} title={t("settings:speech.test_title")}>
                      {isTestPlaying ? <Square className="size-4" /> : <Volume2 className="size-4" />}
                      {isTestPlaying ? t("settings:speech.stop") : t("settings:speech.test")}
                    </Button>
                    <SetCurrentButton
                      current={draft.id === settings.selectedTTSProviderId}
                      onSelect={() => void selectProvider(draft.id)}
                    />
                  </>
                }
              />

              <SettingsGroup fields>
                <SpeechFields fields={fields} section="basic" draft={draft} onPatch={patchFields} />
              </SettingsGroup>

              {fields.some((field) => field.section === "advanced") ? (
                <SettingsAdvancedSection
                  open={advancedOpen}
                  onOpenChange={setAdvancedOpen}
                  attention={hasCustomizedAdvanced(draft, fields, ttsSpec(draft.type)?.template())}
                >
                  <div className="space-y-5 pt-2">
                    <SpeechFields fields={fields} section="advanced" draft={draft} onPatch={patchFields} />
                  </div>
                </SettingsAdvancedSection>
              ) : null}

              <SettingsDetailFooter
                status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
              />
            </SettingsStack>
          </div>
        ) : (
          <EmptyDetail text={t("settings:speech.select_tts")} />
        )}
      </SettingsSplit>

    </SettingsStack>
  );
}

/** Speech > Speech-to-Text: ASR provider list/detail. */
export function AsrSection({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const providers = settings.asrProviders ?? [];
  const [selectedId, setSelectedId] = React.useState(
    settings.selectedASRProviderId ?? providers[0]?.id ?? "",
  );
  const selected = providers.find((provider) => provider.id === selectedId) ?? providers[0];
  const [draft, setDraft] = React.useState<AsrProviderProfile | null>(
    selected ? clone(selected) : null,
  );
  // R8-2: same as TTS panel — debounced autosave via shared hook, realign only on selectedId.
  const autosave = useAutosaveDraft(
    async () => {
      if (!draft) return;
      await saveProvider(draft);
    },
    { onSaveError: (error) => toast.error((error as Error).message) },
  );

  // providersRef: only reload form when selectedId changes; depending on providers would overwrite
  // in-flight keystrokes on every autosave -> onSettings round-trip (R8-2).
  
  const providersRef = React.useRef(providers);
  providersRef.current = providers;
  React.useEffect(() => {
    const next = providersRef.current.find((provider) => provider.id === selectedId) ?? providersRef.current[0];
    setDraft(next ? clone(next) : null);
    autosave.reset();
  }, [selectedId]);

  const saveProvider = React.useCallback(
    async (provider: AsrProviderProfile) => {
      const result = await api.post<{ provider: AsrProviderProfile }>(
        "settings/asr-provider/detail",
        provider,
      );
      const exists = providers.some((item) => item.id === result.provider.id);
      const asrProviders = exists
        ? providers.map((item) => (item.id === result.provider.id ? result.provider : item))
        : [result.provider, ...providers];
      onSettings({
        ...settings,
        asrProviders,
        selectedASRProviderId: settings.selectedASRProviderId ?? result.provider.id,
      });
      setSelectedId(result.provider.id);
    },
    [onSettings, providers, settings],
  );

  const patchDraft = React.useCallback(
    (patch: Partial<AsrProviderProfile>) => {
      autosave.markDirty();
      setDraft((current) => (current ? { ...current, ...patch } : current));
    },
    [autosave],
  );

  const addProvider = React.useCallback(
    async (type: AsrProviderType) => {
      const provider = createAsrProvider(type);
      await saveProvider(provider);
    },
    [saveProvider],
  );

  const reorderProviders = React.useCallback(
    (from: number, to: number) => {
      const asrProviders = moveItem(providers, from, to);
      onSettings({ ...settings, asrProviders });
      void api
        .post("settings/asr-provider/reorder", { ids: asrProviders.map((item) => item.id) })
        .catch((error: Error) => toast.error(error.message));
    },
    [onSettings, providers, settings],
  );

  const selectProvider = React.useCallback(
    async (providerId: string) => {
      setSelectedId(providerId);
      await api.post("settings/asr-provider/select", { id: providerId });
      onSettings({ ...settings, selectedASRProviderId: providerId });
    },
    [onSettings, settings],
  );

  // Duplicate ASR provider (new id, 'Name (N)').
  const copyProviderById = React.useCallback(async (targetId: string) => {
    const target = providers.find((provider) => provider.id === targetId);
    if (!target) return;
    const next: AsrProviderProfile = {
      ...clone(target),
      id: createId(),
      name: copyItemName(String(target.name ?? "") || asrTypeLabel(target.type), new Set(providers.map((provider) => String(provider.name ?? "") || asrTypeLabel(provider.type)))),
    };
    await saveProvider(next);
    toast.success(t("settings:speech.copied", { name: next.name }));
  }, [providers, saveProvider, t]);

  // Delete from list row menu by target id.
  const removeProviderById = React.useCallback(async (targetId: string) => {
    const target = providers.find((provider) => provider.id === targetId);
    if (!target) return;
    // R8-1: confirm destructive delete
    if (!(await confirmDialog({ title: t("settings:speech.asr_delete_confirm", { name: String(target.name ?? "") }), danger: true }))) return;
    // Discard dirty edits and await in-flight save if deleting the currently edited item (F1).
    const removingActive = draft?.id === targetId;
    if (removingActive) await autosave.discard();
    await api.delete(`settings/asr-provider/${encodeURIComponent(targetId)}`);
    const asrProviders = providers.filter((provider) => provider.id !== targetId);
    onSettings({
      ...settings,
      asrProviders,
      selectedASRProviderId:
        settings.selectedASRProviderId === targetId
          ? (asrProviders[0]?.id ?? null)
          : settings.selectedASRProviderId,
    });
    // If deleting the selected row, select the next one; otherwise keep selection.
    if (removingActive) setSelectedId(asrProviders[0]?.id ?? "");
  }, [draft?.id, onSettings, providers, settings, t, autosave]);

  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const fields = draft ? asrFields(draft.type) : [];
  const patchFields = (patch: Draft) => patchDraft(patch as Partial<AsrProviderProfile>);

  return (
    <SettingsSplit
      scroll
      list={
        <div className="space-y-1">
          <SettingsListAddButton
            label={t("settings:speech.add_asr")}
            items={ASR_TYPES.map((type) => ({
              key: type,
              label: asrTypeLabel(type),
              onSelect: () => void addProvider(type),
            }))}
          />
          {providers.map((provider, index) => (
            <SettingsListRow
              key={provider.id}
              id={provider.id}
              index={index}
              active={provider.id === selectedId}
              onSelect={() => setSelectedId(provider.id)}
              onMove={reorderProviders}
              actions={[
                copyRowAction(() => copyProviderById(provider.id)),
                deleteRowAction(() => removeProviderById(provider.id)),
              ]}
            >
              <ProviderListItem
                name={provider.name}
                typeLabel={asrTypeLabel(provider.type)}
                current={provider.id === settings.selectedASRProviderId}
              />
            </SettingsListRow>
          ))}
          {providers.length === 0 ? (
            <div className="p-6 text-center text-sm text-[var(--ds-text-secondary)]">{t("settings:speech.asr_empty")}</div>
          ) : null}
        </div>
      }
    >
      {draft ? (
        <div className="@container">
          <SettingsStack>
            <SettingsDetailHeader
              title={draft.name}
              titlePlaceholder={asrTypeLabel(draft.type)}
              titleLabel={t("settings:speech.name")}
              onTitleCommit={(name) => patchDraft({ name })}
              description={t("settings:speech.asr_detail_desc", { type: asrTypeLabel(draft.type) })}
              action={
                <SetCurrentButton
                  current={draft.id === settings.selectedASRProviderId}
                  onSelect={() => void selectProvider(draft.id)}
                />
              }
            />

            <SettingsGroup fields>
              <SpeechFields fields={fields} section="basic" draft={draft} onPatch={patchFields} />
            </SettingsGroup>

            {fields.some((field) => field.section === "advanced") ? (
              <SettingsAdvancedSection
                open={advancedOpen}
                onOpenChange={setAdvancedOpen}
                attention={hasCustomizedAdvanced(draft, fields, asrSpec(draft.type)?.template())}
              >
                <div className="space-y-5 pt-2">
                  <SpeechFields fields={fields} section="advanced" draft={draft} onPatch={patchFields} />
                </div>
              </SettingsAdvancedSection>
            ) : null}

            <SettingsDetailFooter
              status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
            />
          </SettingsStack>
        </div>
      ) : (
        <EmptyDetail text={t("settings:speech.select_asr")} />
      )}
    </SettingsSplit>
  );
}
