// components/settings/providers/index.tsx — Models > Providers page: list on left, config on right (Connection -> Models -> Test -> Advanced [collapsed]).
// Sub-panels live alongside: login-panel (subscription login), model-list, test-panel, common (pure helpers).
// This file owns draft state and autosave; sub-panels mutate drafts via patchDraft.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Check, Database, ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { SegmentedControl } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { StatusBadge } from "~/components/ui/status-badge";
import { Switch } from "~/components/ui/switch";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { isBalanceResultPathValid } from "~/lib/json-expression";
import { copyItemName } from "~/lib/copy-name";
import { createId } from "~/lib/id";
import { patchSettingsLocal, upsertById } from "~/lib/settings-patch";
import { openExternal } from "~/lib/external-link";
import { DEFAULT_BASE_URLS, type ProviderKind } from "~/lib/provider-base-urls";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { getSettingsParam } from "~/stores/settings-dialog-store";
import type { ProviderModel, ProviderProfile, Settings } from "~/types";
import {
  clone,
  copyRowAction,
  deleteRowAction,
  moveItem,
  PasswordInput,
  SettingsAdvancedSection,
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsField,
  SettingsGroup,
  SettingsKeyValueList,
  SettingsRows,
  SettingsListAddButton,
  SettingsListRow,
  SettingsSplit,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
} from "~/components/settings/shared";
import {
  applyAutoModelType,
  balanceOptionOf,
  createProvider,
  defaultPathForKind,
  endpointPreview,
  hasCustomEndpointPath,
  KIND_LABEL_KEYS,
  modelListEndpointPreview,
  normalizeKindPatch,
  OPENAI_FORMATS,
  PROVIDER_KINDS,
  providerFormatLabelKey,
  providerGetKeyUrl,
  providerKind,
} from "~/components/settings/providers/common";
import { ProviderLoginPanel } from "~/components/settings/providers/login-panel";
import { MultiAccountPool } from "~/components/settings/providers/multi-account-pool";
import { ProviderModelList } from "~/components/settings/providers/model-list";
import { ProviderTestPanel } from "~/components/settings/providers/test-panel";

export function ProvidersSection({
  settings,
  onSettings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  // ?providerId= deep-link is only honored on first mount, so subsequent settings updates
  // (autosave, SSE) don't snap the selection back to the URL value or the default first provider.
  const initialProviderId = React.useMemo(() => {
    const providerId = getSettingsParam("providerId");
    if (providerId && settings.providers.some((provider) => provider.id === providerId))
      return providerId;
    return settings.providers[0]?.id ?? "";
    // Intentionally empty deps: capture only the initial value. We don't want to re-derive on
    // every settings update because that pulls selectedId back to the default.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Deep-link model highlight only applies to the deep-linked provider, not same-named models on other providers.
  const deepLink = React.useMemo(
    () => ({ providerId: getSettingsParam("providerId"), modelId: getSettingsParam("modelId") ?? "" }),
    [],
  );
  const [selectedId, setSelectedId] = React.useState(initialProviderId);
  const selected =
    settings.providers.find((provider) => provider.id === selectedId) ?? settings.providers[0];
  const [draft, setDraft] = React.useState<ProviderProfile | null>(
    selected ? clone(selected) : null,
  );
  const [fetchingModels, setFetchingModels] = React.useState(false);
  const [checkingBalance, setCheckingBalance] = React.useState(false);
  const [balanceResult, setBalanceResult] = React.useState("");
  const [fetchedModels, setFetchedModels] = React.useState<ProviderModel[]>([]);
  // R8-2: debounced autosave uses the shared hook (no dropped keystrokes during in-flight saves).
  const autosave = useAutosaveDraft(
    async () => {
      if (!draft) return;
      await api.post("settings/provider", draft);
      patchSettingsLocal((current) => ({
        providers: current.providers.map((provider) => (provider.id === draft.id ? draft : provider)),
      }));
    },
    { onSaveError: (error) => toast.error((error as Error).message || t("settings:providers.autosave_failed")) },
  );
  const lastSelectedRef = React.useRef(selectedId);

  // Advanced section expansion: persists across provider switches, resets to collapsed on unmount.
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  // providersRef lets this realignment effect read the freshest providers list without
  // depending on settings.providers — otherwise every autosave → onSettings round-trip
  // re-fires the effect and overwrites mid-flight keystrokes. Same class of bug as
  // McpServerEditor; see there for the full rationale.
  const providersRef = React.useRef(settings.providers);
  providersRef.current = settings.providers;
  React.useEffect(() => {
    const next =
      providersRef.current.find((provider) => provider.id === selectedId) ?? providersRef.current[0];
    const selectedChanged = lastSelectedRef.current !== selectedId;
    lastSelectedRef.current = selectedId;
    setDraft(next ? clone(next) : null);
    autosave.reset();
    if (selectedChanged) {
      setFetchedModels([]);
      setBalanceResult("");
    }
  }, [selectedId]);

  // Login/logout are server-side writes (commitLogin sets enabled=true and seeds bundled models; logoutProvider
  // sets enabled=false and strips oauth), while draft intentionally ignores SSE refreshes to protect typing.
  // Realign draft with server truth only when login state flips so model list/enabled stay current.
  const signedIn = selected?.oauthStatus?.signedIn === true;
  const lastSignedInRef = React.useRef(signedIn);
  React.useEffect(() => {
    if (lastSignedInRef.current === signedIn) return;
    lastSignedInRef.current = signedIn;
    if (!selected) return;
    setDraft(clone(selected));
    // Use discard instead of reset: flushing here would POST the pre-login draft closure and overwrite
    // newly seeded models/enabled. On login state flip, server truth wins and pending edits must be discarded.
    void autosave.discard();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, selected?.id]);

  if (!draft) return null;
  const balanceOption = balanceOptionOf(draft);
  const kind = providerKind(draft) as ProviderKind;
  const providerHeaders = (Array.isArray(draft.customHeaders) ? draft.customHeaders : []).map((header) => ({
    key: textValue(header?.name),
    value: textValue(header?.value),
  }));

  const patchDraft = (patch: Partial<ProviderProfile>) => {
    autosave.markDirty();
    setDraft((current) => (current ? { ...current, ...patch } : current));
  };
  // Ensure server has the current draft before testing or checking balance (force saves unconditionally).
  const save = () => autosave.saveNow({ force: true });
  const fetchModels = async () => {
    // Subscription providers store credentials in server-side oauth (frontend apiKey is empty) — check oauthStatus.
    if (draft.authMode !== "oauth" && !textValue(draft.apiKey).trim()) {
      toast.error(t("settings:providers.key_required_fetch"));
      return;
    }
    setFetchingModels(true);
    try {
      await api.post("settings/provider", draft);
      const result = await api.post<{ endpoint: string; models: ProviderModel[] }>(
        "settings/provider/models",
        { providerId: draft.id, save: true },
      );

      const models = result.models.map(applyAutoModelType);
      setFetchedModels(result.models);
      patchDraft({ models });
      toast.success(t("settings:providers.fetched_models", { count: result.models.length }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:providers.fetch_failed"));
    } finally {
      setFetchingModels(false);
    }
  };
  const handleToggleEnabled = async (enabled: boolean) => {
    // Turning off: disable directly
    if (!enabled) {
      patchDraft({ enabled: false });
      return;
    }
    // Already has enabled models: enable directly without auto-fetching
    if ((draft.models ?? []).length > 0) {
      patchDraft({ enabled: true });
      return;
    }
    // Empty list: persist current config first so server has latest baseUrl/apiKey, then fetch upstream models
    // Subscription providers store credentials in server-side oauth (frontend apiKey is empty) — check oauthStatus.
    if (draft.authMode !== "oauth" && !textValue(draft.apiKey).trim()) {
      toast.error(t("settings:providers.key_required_enable"));
      return;
    }
    setFetchingModels(true);
    try {
      await api.post("settings/provider", draft);
      const result = await api.post<{ endpoint: string; models: ProviderModel[] }>(
        "settings/provider/models",
        { providerId: draft.id, save: true },
      );
      if (!result.models.length) {
        toast.error(t("settings:providers.no_models_enable"));
        return;
      }
      // Classify CHAT / IMAGE / EMBEDDING consistently with single-item toggle


      const models = result.models.map(applyAutoModelType);
      setFetchedModels(result.models);
      patchDraft({ models });
      patchDraft({ enabled: true, models });
      toast.success(t("settings:providers.enabled_models", { count: models.length }));
    } catch (error) {
      // Do not patch enabled — keep disabled
      toast.error(error instanceof Error ? error.message : t("settings:providers.enable_fetch_failed"));
    } finally {
      setFetchingModels(false);
    }
  };
  const checkBalance = async () => {
    setCheckingBalance(true);
    setBalanceResult(t("settings:providers.balance_querying"));
    try {
      await save();
      const result = await api.post<{ value: string; endpoint: string; preview: string }>(
        "settings/provider/balance",
        { providerId: draft.id, save: true },
        { timeout: false },
      );
      setBalanceResult(t("settings:providers.balance_done", { value: result.value, endpoint: result.endpoint, preview: result.preview }));
      toast.success(t("settings:providers.balance_ok", { value: result.value }));
    } catch (error) {
      const message = error instanceof Error ? error.message : t("settings:providers.balance_failed");
      setBalanceResult(message);
      toast.error(message);
    } finally {
      setCheckingBalance(false);
    }
  };
  const addProvider = async () => {
    const next = createProvider();
    next.name = t("settings:providers.custom_name");
    next.shortDescription = t("settings:providers.custom_desc");
    await api.post("settings/provider", next);
    patchSettingsLocal((current) => ({ providers: upsertById(current.providers, next) }));
    setSelectedId(next.id);
    toast.success(t("settings:providers.added"));
  };
  // Duplicate provider: clone config with new id and "Name (N)" suffix. Strip oauth/subscription login
  // state into a plain apiKey copy since OAuth credentials are server-side and account-bound.
  const copyProviderById = async (targetId: string) => {
    const target = settings.providers.find((provider) => provider.id === targetId);
    if (!target) return;
    const { oauthStatus: _view, authMode: _mode, ...rest } = target;
    const next: ProviderProfile = {
      ...clone(rest),
      id: createId(),
      name: copyItemName(target.name, new Set(settings.providers.map((provider) => provider.name))),
      enabled: false,
      testPassed: false,
      testPassedAt: 0,
    };
    try {
      await api.post("settings/provider", next);
      patchSettingsLocal((current) => ({ providers: upsertById(current.providers, next) }));
      setSelectedId(next.id);
      toast.success(t("settings:providers.copied", { name: next.name }));
    } catch (error) {
      toast.error((error as Error).message || t("settings:providers.copy_failed"));
    }
  };

  const moveProvider = async (from: number, to: number) => {
    const nextProviders = moveItem(settings.providers, from, to);
    patchSettingsLocal({ providers: nextProviders });
    await api.post("settings/provider/reorder", {
      ids: nextProviders.map((provider) => provider.id),
    });
  };

  const isOauth = draft.authMode === "oauth";
  // Show an indicator dot when collapsed if any advanced field has a non-default value.
  const advancedAttention =
    providerHeaders.some((header) => header.key.trim() !== "") ||
    (!isOauth &&
      kind === "openai" &&
      (hasCustomEndpointPath(draft) || draft.includeHistoryReasoning === false || draft.promptCacheKey === true)) ||
    (!isOauth && kind === "claude" && draft.promptCaching === true) ||
    (!isOauth && kind === "google" && draft.useInteractionsApi === true) ||
    balanceOption.enabled === true;
  const getKeyUrl = providerGetKeyUrl(textValue(draft.baseUrl));
  const resultPathValid = isBalanceResultPathValid(textValue(balanceOption.resultPath));

  const changeKind = (value: ProviderKind, useResponseApi?: boolean) => {
    // Switching API type is an edit and must mark dirty so autosave persists it
    autosave.markDirty();
    const next: ProviderProfile = {
      ...normalizeKindPatch(draft, value),
      ...(useResponseApi !== undefined ? { useResponseApi } : {}),
    };
    // Notify user when base URL (or collapsed path suffix) is auto-updated; stay quiet for custom URLs.
    const baseChanged = next.baseUrl !== textValue(draft.baseUrl) && textValue(draft.baseUrl) !== "";
    const pathReset = hasCustomEndpointPath(draft);
    if (baseChanged || pathReset) {
      toast(
        [
          baseChanged ? t("settings:providers.base_url_switched", { url: next.baseUrl }) : null,
          pathReset ? t("settings:providers.path_reset_on_kind") : null,
        ]
          .filter(Boolean)
          .join(" "),
      );
    }
    setDraft(next);
  };

  // Already OpenAI format: only switch protocol (keep URL/path); otherwise run full format switch.
  const selectOpenAiFormat = (useResponseApi: boolean) => {
    if (kind !== "openai") {
      changeKind("openai", useResponseApi);
      return;
    }
    if ((draft.useResponseApi === true) !== useResponseApi) patchDraft({ useResponseApi });
  };

  const kindItems = PROVIDER_KINDS.map((value) =>
    value === "openai"
      ? {
          value,
          label: t(KIND_LABEL_KEYS[value]),
          wrap: (button: React.ReactElement) => (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-(--radix-dropdown-menu-trigger-width)">
                {OPENAI_FORMATS.map((format) => {
                  const active = kind === "openai" && (draft.useResponseApi === true) === format.responseApi;
                  return (
                    <DropdownMenuItem
                      key={String(format.responseApi)}
                      data-active={active || undefined}
                      onSelect={() => selectOpenAiFormat(format.responseApi)}
                    >
                      <span className="flex w-[18px] shrink-0 items-center justify-center">
                        {active ? <Check className="size-4 !text-current" /> : null}
                      </span>
                      <span className="min-w-0 flex-1 truncate">{t(format.labelKey)}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ),
        }
      : { value, label: t(KIND_LABEL_KEYS[value]) },
  );

  // Delete from list row (context menu / hover "...") by row id. At least one provider must remain.
  const deleteProviderById = async (targetId: string) => {
    if (settings.providers.length <= 1) return;
    const target = settings.providers.find((item) => item.id === targetId);
    if (!target) return;
    if (!(await confirmDialog({ title: t("settings:providers.delete_confirm", { name: target.name }), danger: true }))) return;
    // Prevent resurrection: discard pending edits if deleting the currently edited provider.
    const removingActive = draft.id === targetId;
    if (removingActive) await autosave.discard();
    await api.delete(`settings/provider/${encodeURIComponent(targetId)}`);
    let nextId = "";
    patchSettingsLocal((current) => {
      const providers = current.providers.filter((item) => item.id !== targetId);
      nextId = providers[0]?.id ?? "";
      return { providers };
    });
    // If deleting the selected row, select the next one; otherwise keep current selection.
    if (removingActive) setSelectedId(nextId);
    toast.success(t("settings:providers.deleted"));
  };

  return (
    <SettingsSplit
      scroll
      list={
        <div className="space-y-1">
          <SettingsListAddButton label={t("settings:providers.add")} onClick={() => void addProvider()} />
          {settings.providers.map((provider, index) => (
            <SettingsListRow
              key={provider.id}
              id={provider.id}
              index={index}
              active={provider.id === draft.id}
              onSelect={() => setSelectedId(provider.id)}
              onMove={moveProvider}
              actions={[
                copyRowAction(() => copyProviderById(provider.id)),
                // Keep at least one provider: disable delete when only one remains.
                ...(settings.providers.length > 1
                  ? [deleteRowAction(() => deleteProviderById(provider.id))]
                  : []),
              ]}
              badge={
                provider.authMode === "oauth" ? (
                  <StatusBadge tone="brand">{t("settings:providers.oauth.badge")}</StatusBadge>
                ) : null
              }
            >
              <span className="grid min-w-0 grid-cols-[28px_10px_minmax(0,1fr)] items-center gap-2 text-left">
                <AIIcon name={provider.name} size={24} className="justify-self-start" />
                <span
                  className={`size-2 rounded-full ${provider.enabled ? "bg-success" : "bg-muted-foreground/40"}`}
                />
                <span className="min-w-0 flex-1 truncate">{provider.name}</span>
              </span>
            </SettingsListRow>
          ))}
        </div>
      }
    >
      <div className="@container">
        <SettingsStack>
          <SettingsDetailHeader
            title={draft.name}
            titlePlaceholder={t(providerFormatLabelKey(kind, draft))}
            titleLabel={t("settings:providers.name")}
            onTitleCommit={(name) => patchDraft({ name })}
            description={textValue(draft.shortDescription) || t(providerFormatLabelKey(kind, draft))}
            action={
              <label className="flex items-center gap-2 text-sm text-[var(--ds-text-secondary)]">
                {t("settings:providers.enabled_label")}
                <Switch
                  checked={draft.enabled}
                  disabled={fetchingModels}
                  onCheckedChange={(enabled) => void handleToggleEnabled(enabled)}
                />
              </label>
            }
          />

          <SettingsGroup title={t("settings:providers.connection_title")} fields>
            {!isOauth ? (
              <>
                <SettingsField label={t("settings:providers.type")}>
                  <SegmentedControl
                    stretch
                    aria-label={t("settings:providers.type")}
                    items={kindItems}
                    value={kind}
                    onChange={changeKind}
                  />
                </SettingsField>
                <SettingsField
                  label="Base URL"
                  hint={
                    <span className="block space-y-0.5 break-all">
                      <span className="block">{t("settings:providers.chat_url", { url: endpointPreview(draft) })}</span>
                      <span className="block">
                        {t("settings:providers.models_url", { url: modelListEndpointPreview(draft) })}
                      </span>
                    </span>
                  }
                >
                  <Input
                    value={textValue(draft.baseUrl)}
                    onChange={(event) => patchDraft({ baseUrl: event.target.value })}
                    placeholder={DEFAULT_BASE_URLS[kind]}
                  />
                </SettingsField>
              </>
            ) : null}
            {isOauth ? (
              // Read login state from SSE truth (selected), not draft. Key on provider.id to force remount on switch
              // and clear transient manualCode/textInput/auth URL state.
              draft.id === "google-gemini-oauth" || draft.id === "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21" ? (
                <MultiAccountPool key={(selected ?? draft).id} provider={selected ?? draft} accountType="gemini" />
              ) : draft.id === "7ce7e322-b995-4b0c-9d48-42e08dcfcdda" || draft.name.toLowerCase() === "codex" ? (
                <MultiAccountPool key={(selected ?? draft).id} provider={selected ?? draft} accountType="chatgpt" />
              ) : (
                <div className="space-y-4">
                  <ProviderLoginPanel key={(selected ?? draft).id} provider={selected ?? draft} />
                  {(draft.name.toLowerCase().includes("chatgpt") ||
                    draft.id === "98d0557b-0700-41e5-b1d6-ee875a53ae5a" ||
                    draft.id === "e5787ce2-598e-49b0-9889-cb4a6ec7c014") && (
                    <MultiAccountPool key={`pool-${(selected ?? draft).id}`} provider={selected ?? draft} accountType="chatgpt" />
                  )}
                </div>
              )
            ) : (
              <SettingsField
                label="API Key"
                hint={t("settings:providers.api_key_multi_hint", {
                  defaultValue: "Supports multiple API keys (separated by commas or newlines), rotated automatically via Round-Robin / LRU",
                })}
                trailing={
                  getKeyUrl ? (
                    <button
                      type="button"
                      onClick={() => void openExternal(getKeyUrl)}
                      className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                      title={t("settings:providers.get_key_title")}
                    >
                      <ExternalLink className="size-3" />
                      {t("settings:providers.get_key")}
                    </button>
                  ) : undefined
                }
              >
                <PasswordInput
                  value={textValue(draft.apiKey)}
                  onChange={(apiKey) => patchDraft({ apiKey })}
                  placeholder="sk-... (multiple keys supported, separated by commas or newlines)"
                />
              </SettingsField>
            )}
          </SettingsGroup>


          <ProviderModelList
            key={`models:${draft.id}`}
            draft={draft}
            fetchedModels={fetchedModels}
            fetching={fetchingModels}
            onFetch={() => void fetchModels()}
            patchDraft={patchDraft}
            focusModelId={draft.id === deepLink.providerId ? deepLink.modelId : ""}
          />

          <ProviderTestPanel
            key={`test:${draft.id}`}
            draft={draft}
            fetchedModels={fetchedModels}
            onBeforeTest={save}
            onSettings={onSettings}
          />


          <SettingsAdvancedSection open={advancedOpen} onOpenChange={setAdvancedOpen} attention={advancedAttention}>
            <SettingsRows>
              {!isOauth && kind === "openai" ? (
                // Path suffix binds to the selected protocol: Chat Completions -> chatCompletionsPath, Responses API -> responsesPath.
                <div className="py-3">
                  <SettingsField
                    label={
                      draft.useResponseApi === true
                        ? t("settings:providers.responses_path_label")
                        : t("settings:providers.chat_completions_path_label")
                    }
                  >
                    <Input
                      value={
                        draft.useResponseApi === true
                          ? textValue(draft.responsesPath) || "/responses"
                          : textValue(draft.chatCompletionsPath) || defaultPathForKind(kind)
                      }
                      onChange={(event) =>
                        patchDraft(
                          draft.useResponseApi === true
                            ? { responsesPath: event.target.value }
                            : { chatCompletionsPath: event.target.value },
                        )
                      }
                    />
                  </SettingsField>
                </div>
              ) : null}
              {!isOauth && kind === "openai" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.history_reasoning_title")}
                  description={t("settings:providers.history_reasoning_desc")}
                  checked={draft.includeHistoryReasoning !== false}
                  onCheckedChange={(includeHistoryReasoning) => patchDraft({ includeHistoryReasoning })}
                />
              ) : null}
              {!isOauth && kind === "openai" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.prompt_cache_key_title")}
                  description={t("settings:providers.prompt_cache_key_desc")}
                  checked={draft.promptCacheKey === true}
                  onCheckedChange={(promptCacheKey) => patchDraft({ promptCacheKey })}
                />
              ) : null}
              {!isOauth && kind === "google" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.interactions_title")}
                  description={t("settings:providers.interactions_desc")}
                  checked={draft.useInteractionsApi === true}
                  onCheckedChange={(useInteractionsApi) => patchDraft({ useInteractionsApi })}
                />
              ) : null}
              {!isOauth && kind === "claude" ? (
                <SettingsSwitchRow
                  label={t("settings:providers.prompt_cache_title")}
                  description={t("settings:providers.prompt_cache_desc")}
                  checked={draft.promptCaching === true}
                  onCheckedChange={(promptCaching) => patchDraft({ promptCaching })}
                >
                  {draft.promptCaching === true ? (
                    <SettingsField label={t("settings:providers.cache_ttl")}>
                      <Select
                        value={textValue(draft.promptCacheTtl) || "5m"}
                        onValueChange={(promptCacheTtl) => patchDraft({ promptCacheTtl: promptCacheTtl as "5m" | "1h" })}
                      >
                        <SelectTrigger className="w-full max-w-60" aria-label={t("settings:providers.cache_ttl")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="5m">{t("settings:providers.cache_5m")}</SelectItem>
                          <SelectItem value="1h">{t("settings:providers.cache_1h")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </SettingsField>
                  ) : null}
                </SettingsSwitchRow>
              ) : null}
              <SettingsSwitchRow
                label={t("settings:providers.balance_title")}
                description={t("settings:providers.balance_desc")}
                checked={balanceOption.enabled === true}
                onCheckedChange={(enabled) => patchDraft({ balanceOption: { ...balanceOptionOf(draft), enabled } })}
              >
                {balanceOption.enabled === true ? (
                  <div className="space-y-3">
                    <div className="grid gap-3 @xl:grid-cols-2">
                      <SettingsField label={t("settings:providers.balance_api_path")}>
                        <Input
                          value={textValue(balanceOption.apiPath) || "/credits"}
                          onChange={(event) =>
                            patchDraft({ balanceOption: { ...balanceOptionOf(draft), apiPath: event.target.value } })
                          }
                        />
                      </SettingsField>
                      <SettingsField
                        label={t("settings:providers.balance_result_path")}
                        hint={
                          resultPathValid ? undefined : (
                            <span className="text-destructive">
                              {t("settings:providers.balance_result_path_invalid")}
                            </span>
                          )
                        }
                      >
                        <Input
                          value={textValue(balanceOption.resultPath)}
                          onChange={(event) =>
                            patchDraft({ balanceOption: { ...balanceOptionOf(draft), resultPath: event.target.value } })
                          }
                          aria-invalid={!resultPathValid}
                        />
                      </SettingsField>
                    </div>
                    <Button
                      type="button"
                      variant="tertiary"
                      size="compact"
                      onClick={() => void checkBalance()}
                      disabled={checkingBalance}
                    >
                      {checkingBalance ? <Loader2 className="animate-spin" /> : <Database />}
                      {t("settings:providers.query")}
                    </Button>
                    {balanceResult ? (
                      <pre className="max-h-56 overflow-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3 text-xs whitespace-pre-wrap">
                        {balanceResult}
                      </pre>
                    ) : null}
                  </div>
                ) : null}
              </SettingsSwitchRow>
              {/* Provider-level custom headers (aligned with APP #1952): applies to all types, base layer of 3-tier chain. */}
              <div className="py-3">
                <SettingsKeyValueList
                  label={t("settings:providers.custom_headers_title")}
                  description={t("settings:providers.custom_headers_desc")}
                  items={providerHeaders}
                  onChange={(next) => patchDraft({ customHeaders: next.map((item) => ({ name: item.key, value: item.value })) })}
                  keyPlaceholder={t("settings:common.header_name")}
                  valuePlaceholder={t("settings:common.header_value")}
                  emptyText={t("settings:common.no_headers")}
                  removeLabel={t("settings:common.delete_header")}
                  keySuggestions
                />
              </div>
            </SettingsRows>
          </SettingsAdvancedSection>

          <SettingsDetailFooter
            status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
          />
        </SettingsStack>
      </div>
    </SettingsSplit>
  );
}
