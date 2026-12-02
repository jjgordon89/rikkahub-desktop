// components/settings/search.tsx — Network > Search Engines (configure/test/reorder)

import * as React from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, Database, Link2, Loader2, Plus, X, XCircle } from "lucide-react";
import { toast } from "sonner";
import { AIIcon } from "~/components/ui/ai-icon";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import { extractErrorMessage } from "~/lib/error";
import { cn } from "~/lib/utils";
import { copyItemName } from "~/lib/copy-name";
import { createId } from "~/lib/id";
import { patchSettingsLocal, upsertById } from "~/lib/settings-patch";
import { refreshSettingsStore } from "~/lib/settings-sync";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import type { SearchServiceOption, Settings } from "~/types";
// Endpoint registry (shared frontend/backend source): URL field visibility, placeholder, target field, and preview.
import {
  customUrlFieldOf,
  hasCustomServiceEndpoint,
  hasServiceEndpoint,
  resolveServiceEndpoint,
  serviceEndpointBase,
} from "@server/search/service-endpoints";
import { resolveSearchDepth, searchDepthSpecOf } from "@server/search/service-depth";
import { searchSelectionAfterDelete } from "@server/foundation/search-selection";
import {
  clone,
  copyRowAction,
  deleteRowAction,
  moveItem,
  numberText,
  PasswordInput,
  SettingsAdvancedSection,
  SettingsDetailFooter,
  SettingsDetailHeader,
  SettingsField,
  SettingsListAddButton,
  SettingsListRow,
  SettingsSplit,
  SettingsStack,
  SettingsSwitchRow,
  textValue,
} from "~/components/settings/shared";

// Canonical labels for search services. Used in both the settings dropdown and as the
// AIIcon lookup key so the logo follows the type, not the user-entered display name.
// Order mirrors APP SearchServiceOptions.TYPES(the "add provider" picker order).
const SEARCH_SERVICE_TYPE_LABELS: Record<string, string> = {
  bing_local: "Bing",
  rikkahub: "RikkaHub",
  tavily: "Tavily",
  exa: "Exa",
  searxng: "SearXNG",
  linkup: "LinkUp",
  brave: "Brave",
  ollama: "Ollama",
  perplexity: "Perplexity",
  firecrawl: "Firecrawl",
  jina: "Jina",
  grok: "Grok",
  tinyfish: "Tinyfish",
  serper: "Serper",
  custom_js: "Custom JS",
};

// Creatable search service types (same order as SEARCH_SERVICE_TYPE_LABELS / Android TYPES).
// Single source shared by SelectContent and backup's android-contract-sync.test.ts.
const SEARCH_SERVICE_CREATABLE_TYPES = [
  "bing_local",
  "rikkahub",
  "tavily",
  "exa",
  "searxng",
  "linkup",
  "brave",
  "ollama",
  "perplexity",
  "firecrawl",
  "jina",
  "grok",
  "tinyfish",
  "serper",
  "custom_js",
] as const;

function searchServiceLabelForType(type: string | null | undefined): string {
  const key = String(type ?? "")
    .trim()
    .toLowerCase();
  if (!key) return "Search";
  return SEARCH_SERVICE_TYPE_LABELS[key] ?? key;
}

// Delimiter matches backend splitSearchApiKeys / Android KeyRoulette (/[\s,]+/).
// Split into multiple inputs for editing and join back on write to preserve schema compatibility.
const SEARCH_KEY_SPLIT = /[\s,]+/;

/** Matches backend maskSearchKey: server test results return masked keys, so the UI
 *  masks local input keys with the same algorithm to match per-key status icons. */
function maskSearchKey(key: string): string {
  const k = key.trim();
  if (k.length === 0) return "";
  if (k.length <= 4) return `${k[0]}***`;
  if (k.length <= 8) return `${k.slice(0, 2)}***${k.slice(-2)}`;
  return `${k.slice(0, 3)}***${k.slice(-3)}`;
}

/** Multi-key editor for search services: one key per input, trailing "x" to remove, "+" to append.
 *  Displays inline pass/fail icons matched by masked key.
 *
 *  Data flow: parent stores a single string (matching backend splitSearchApiKeys / Android),
 *  which cannot represent empty inputs on split/join round-trips. Local state holds the input
 *  array, `onChange` emits only non-empty keys, and external `value` changes sync only when
 *  the non-empty sequence differs. */
function SearchApiKeyList({
  value,
  onChange,
  testEntries,
}: {
  value: string;
  onChange: (value: string) => void;
  testEntries: Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }>;
}) {
  const { t } = useTranslation();
  const [keys, setKeys] = React.useState<string[]>(() => {
    const parts = value.split(SEARCH_KEY_SPLIT).map((k) => k.trim()).filter(Boolean);
    return parts.length > 0 ? parts : [""];
  });

  // Sync on external value change only when the non-empty key sequence differs,
  // preserving in-progress empty inputs and avoiding commit->onChange->value loops.
  React.useEffect(() => {
    const parts = value.split(SEARCH_KEY_SPLIT).map((k) => k.trim()).filter(Boolean);
    const external = parts.length > 0 ? parts : [""];
    const localNonEmpty = keys.filter((k) => k.trim()).map((k) => k.trim());
    if (localNonEmpty.join("\n") !== external.join("\n")) setKeys(external);
    // Intentionally omit `keys`: commit already updated local state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  // Update local state immediately (keeping empty inputs); emit only non-empty keys joined by newline.
  const commit = (next: string[]) => {
    setKeys(next);
    onChange(next.filter((k) => k.trim()).join("\n"));
  };
  const update = (index: number, val: string) => {
    const next = [...keys];
    next[index] = val;
    commit(next);
  };
  const add = () => commit([...keys, ""]);
  const remove = (index: number) => {
    if (keys.length <= 1) {
      commit([""]); // Only input: clear it while keeping one editable box
      return;
    }
    commit(keys.filter((_, i) => i !== index));
  };
  // Trim trailing empty inputs on blur; leave middle empty inputs intact.
  const trimTrailingEmpty = () => {
    let next = [...keys];
    while (next.length > 1 && next[next.length - 1].trim() === "") next.pop();
    if (next.length !== keys.length) commit(next);
  };

  return (
    <div className="space-y-2">
      {keys.map((key, index) => {
        // Editing a key changes its masked value, clearing any stale test status icon.
        const entry = key ? testEntries.find((e) => e.key === maskSearchKey(key)) : undefined;
        return (
          <div key={index} className="flex items-center gap-2">
            <div className="flex-1">
              <PasswordInput value={key} onChange={(v) => update(index, v)} onBlur={trimTrailingEmpty} />
            </div>
            {entry ? (
              entry.status === "ok" ? (
                <CheckCircle2
                  className="size-4 shrink-0 text-success"
                  aria-label={t("settings:search.key_ok")}
                />
              ) : (
                // Put `title` on the span (SVG title attributes do not trigger browser tooltips) to show raw error on hover.
                <span className="flex shrink-0" title={entry.detail || undefined}>
                  <XCircle
                    className="size-4 shrink-0 text-destructive"
                    aria-label={t(`settings:search.key_fail_${entry.failCode ?? "other"}`)}
                  />
                </span>
              )
            ) : null}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => remove(index)}
              aria-label={t("settings:search.key_remove")}
              title={t("settings:search.key_remove")}
            >
              <X className="size-4" />
            </Button>
          </div>
        );
      })}
      {/* Place "+" below so all key inputs have uniform width. */}
      <Button type="button" variant="tertiary" size="compact" onClick={add} className="w-full justify-center">
        <Plus className="size-4" />
        {t("settings:search.key_add")}
      </Button>
    </div>
  );
}

const DEFAULT_CUSTOM_JS_SEARCH_SCRIPT = `async function search(query, resultSize) {
  const encoded = encodeURIComponent(query);
  const res = await fetch("https://example.com/search?q=" + encoded + "&limit=" + resultSize);
  const data = await res.json();
  return {
    items: data.results.map(function(r) {
      return { title: r.title, url: r.url, text: r.snippet };
    })
  };
}`;

const DEFAULT_CUSTOM_JS_SCRAPE_SCRIPT = `async function scrape(urls) {
  return {
    urls: await Promise.all(urls.map(async function(url) {
      const res = await fetch(url);
      const body = await res.text();
      return { url: url, content: body };
    }))
  };
}`;

function createSearchService(): Record<string, unknown> {
  return {
    id: createId(),
    type: "tavily",
    name: "Tavily",
    apiKey: "",
    depth: "advanced",
  };
}

function toSearchService(value: Record<string, unknown>): SearchServiceOption {
  return { ...value, id: String(value.id ?? createId()) } as SearchServiceOption;
}

export function SearchSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const [selectedId, setSelectedId] = React.useState(
    String(
      settings.searchServices[settings.searchServiceSelected]?.id ??
        settings.searchServices[0]?.id ??
        "",
    ),
  );
  const selected = (settings.searchServices.find((item) => String(item.id) === selectedId) ??
    settings.searchServices[0]) as Record<string, unknown> | undefined;
  const [draft, setDraft] = React.useState<Record<string, unknown>>(
    selected ? clone(selected) : createSearchService(),
  );
  const [testing, setTesting] = React.useState(false);
  const [testResult, setTestResult] = React.useState("");
  const [keyTestEntries, setKeyTestEntries] = React.useState<
    Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }>
  >([]);
  const { t } = useTranslation();
  const fieldId = React.useId();
  // Advanced settings open state: persists across service switches, resets on page unmount.
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const [customJsSaving, setCustomJsSaving] = React.useState(false);

  const setCustomJsExecution = async (enabled: boolean) => {
    if (enabled === Boolean(settings.enableCustomJsExecution) || customJsSaving) return;
    if (enabled) {
      const ok = await confirmDialog({
        title: t("settings:search.custom_js_execution_confirm_title"),
        description: t("settings:search.custom_js_execution_confirm_body"),
        confirmLabel: t("settings:search.custom_js_execution_confirm_action"),
        danger: true,
      });
      if (!ok) return;
    }
    setCustomJsSaving(true);
    try {
      await api.post<{ status: string; enabled: boolean }>("settings/search/custom-js-execution", { enabled });
      patchSettingsLocal({ enableCustomJsExecution: enabled });
    } catch (err) {
      toast.error(extractErrorMessage(err, t("settings:search.custom_js_execution_failed")));
    } finally {
      setCustomJsSaving(false);
    }
  };

  // Debounced autosave via shared hook (preserves keystrokes during in-flight saves).
  const autosave = useAutosaveDraft(
    async () => {
      const result = await api.post<{ service: Record<string, unknown> }>(
        "settings/search/service/detail",
        draft,
      );
      const savedService = toSearchService(result.service);
      patchSettingsLocal((current) => ({ searchServices: upsertById(current.searchServices, savedService) }));
    },
    { onSaveError: (error) => toast.error((error as Error).message || t("settings:search.autosave_failed")) },
  );

  // searchServicesRef: avoid re-running this effect after every autosave → onSettings
  // round-trip (would overwrite mid-flight keystrokes). See McpServerEditor for rationale.
  const searchServicesRef = React.useRef(settings.searchServices);
  searchServicesRef.current = settings.searchServices;
  React.useEffect(() => {
    const next = (searchServicesRef.current.find((item) => String(item.id) === selectedId) ??
      searchServicesRef.current[0]) as Record<string, unknown> | undefined;
    if (next) setDraft(clone(next));
    autosave.reset();
    setTestResult("");
  }, [selectedId]);

  const patchDraft = (patch: Record<string, unknown>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...patch }));
  };

  const moveSearchService = async (from: number, to: number) => {
    const searchServices = moveItem(settings.searchServices, from, to);
    const selectedId = settings.searchServices[settings.searchServiceSelected]?.id;
    const searchServiceSelected = Math.max(
      0,
      searchServices.findIndex((item) => item.id === selectedId),
    );
    patchSettingsLocal({ searchServices, searchServiceSelected });
    await api.post("settings/search/reorder", {
      ids: searchServices.map((item) => item.id),
      selectedId,
    });
  };
  // Flush current draft to server before testing without hijacking global searchServiceSelected.
  const save = () => autosave.saveNow({ force: true });
  const addService = () => {
    const service = createSearchService();
    void api
      .post<{ service: Record<string, unknown> }>("settings/search/service/detail", service)
      .then((result) => {
        const savedService = toSearchService(result.service);
        // Append and open for editing without changing the active conversation's search service.
        patchSettingsLocal((current) => ({ searchServices: upsertById(current.searchServices, savedService) }));
        setDraft(savedService as unknown as Record<string, unknown>);
        setSelectedId(String(savedService.id));
        setTestResult("");
        toast.success(t("settings:search.added"));
      })
      .catch((error: Error) => toast.error(error.message || t("settings:search.add_failed")));
  };
  const test = async () => {
    setTesting(true);
    setTestResult(t("settings:search.testing_start"));
    setKeyTestEntries([]);
    try {
      await save();
      const result = await api.post<{
        status: "ok" | "fail";
        endpoint: string;
        preview: string;
        keys?: Array<{ key: string; status: "ok" | "fail"; failCode?: string; detail?: string }>;
      }>("settings/search/service/test", draft);
      const keys = Array.isArray(result.keys) ? result.keys : [];
      const okCount = keys.filter((k) => k.status === "ok").length;
      if (result.status === "ok") {
        if (keys.length > 1 && okCount < keys.length) {
          setTestResult(
            t("settings:search.test_partial", {
              endpoint: result.endpoint,
              ok: okCount,
              total: keys.length,
              failed: keys.length - okCount,
              preview: result.preview,
            }),
          );
        } else if (keys.length > 1) {
          setTestResult(
            t("settings:search.test_all_ok", {
              endpoint: result.endpoint,
              count: keys.length,
              preview: result.preview,
            }),
          );
        } else {
          setTestResult(
            t("settings:search.test_success", { endpoint: result.endpoint, preview: result.preview }),
          );
        }
        toast.success(t("settings:search.test_ok"));
        // Refresh settings so the "Test passed" badge updates (server marks testPassed on success).
        await refreshSettingsStore();
      } else {
        // Multi-key failure: show summary + per-key details; single-key failure: show friendly
        // reason alongside the raw underlying server error for troubleshooting.
        const singleFailReason =
          keys.length === 1
            ? t(`settings:search.key_fail_${keys[0]?.failCode ?? "other"}`)
            : null;
        const singleFailDetail = keys.length === 1 ? keys[0]?.detail : undefined;
        setTestResult(
          keys.length > 1
            ? t("settings:search.test_all_failed", { count: keys.length })
            : [singleFailReason ?? t("settings:search.test_failed"), singleFailDetail].filter(Boolean).join("\n\n"),
        );
        toast.error(singleFailReason ?? t("settings:search.test_failed"));
      }
      setKeyTestEntries(keys);
    } catch (error) {
      // Keyless services (searxng/custom_js) and network errors throw non-2xx and land here.
      const message = error instanceof Error ? error.message : t("settings:search.test_failed");
      setTestResult(message);
      setKeyTestEntries([]);
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };
  // Duplicate search service: clone config with a new id and suffixed name; reset testPassed
  // so the user explicitly tests the new entry.
  const copyServiceById = async (targetId: string) => {
    const target = settings.searchServices.find((item) => String(item.id) === targetId);
    if (!target) return;
    const { testPassed: _p, testPassedAt: _t, ...rest } = target as Record<string, unknown>;
    const next = {
      ...clone(rest),
      id: createId(),
      name: copyItemName(
        textValue(target.name) || searchServiceLabelForType(textValue(target.type)),
        new Set(settings.searchServices.map((item) => textValue(item.name) || searchServiceLabelForType(textValue(item.type)))),
      ),
    } as Record<string, unknown>;
    void api
      .post<{ service: Record<string, unknown> }>("settings/search/service/detail", next)
      .then((result) => {
        // Append and open for editing without changing the active search service (same as addService).
        patchSettingsLocal((current) => ({ searchServices: upsertById(current.searchServices, toSearchService(result.service)) }));
        setDraft(toSearchService(result.service) as unknown as Record<string, unknown>);
        setSelectedId(String(result.service.id));
        setTestResult("");
        toast.success(t("settings:search.copied", { name: textValue(next.name) }));
      })
      .catch((error: Error) => toast.error(error.message || t("settings:search.copy_failed")));
  };

  // Delete is triggered from the list row menu by row id, independent of the detail draft.
  const removeById = async (targetId: string) => {
    const target = settings.searchServices.find((item) => String(item.id) === targetId);
    if (!target) return;
    if (
      !(await confirmDialog({
        title: t("settings:search.delete_confirm", {
          name: textValue(target.name) || textValue(target.type),
        }),
        danger: true,
      }))
    )
      return;
    // Anti-resurrection: discard only when deleting the currently edited item so DELETE cannot race with a late POST.
    const removingActive = String(draft.id) === targetId;
    if (removingActive) await autosave.discard();
    await api.delete(`settings/search/service/${encodeURIComponent(targetId)}`);
    let searchServices: Settings["searchServices"] = [];
    patchSettingsLocal((current) => {
      searchServices = current.searchServices.filter((item) => String(item.id) !== targetId);
      return {
        searchServices,
        searchServiceSelected: searchSelectionAfterDelete(
          current.searchServices,
          current.searchServiceSelected,
          targetId,
        ),
      };
    });
    if (removingActive) {
      setSelectedId(String(searchServices[0]?.id ?? ""));
      // Deleted last item: reset to a blank draft so subsequent edits cannot resurrect the deleted entity.
      if (!searchServices.length) setDraft(createSearchService());
    }
    toast.success(t("settings:search.deleted"));
  };

  // Place test results right after basic fields so an expanded Advanced section does not push them down.
  const testPanel =
    testResult || keyTestEntries.length > 1 ? (
      <div className="mt-4 space-y-3">
        {testResult ? (
          <pre className="max-h-56 overflow-auto rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3 text-xs whitespace-pre-wrap">
            {testResult}
          </pre>
        ) : null}
        {keyTestEntries.length > 1 ? (
          <div className="space-y-1.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] p-3">
            <div className="text-xs font-medium text-[var(--ds-text-secondary)]">
              {t("settings:search.key_status_title")}
            </div>
            {keyTestEntries.map((entry, index) => (
              <div key={index} className="space-y-0.5">
                <div className="flex items-center gap-2 text-xs">
                  {entry.status === "ok" ? (
                    <CheckCircle2 className="size-3.5 shrink-0 text-[var(--ds-success)]" />
                  ) : (
                    <XCircle className="size-3.5 shrink-0 text-[var(--ds-danger)]" />
                  )}
                  <code className="font-mono">{entry.key}</code>
                  <span
                    className={cn(
                      "text-[var(--ds-text-secondary)]",
                      entry.status === "fail" && "text-[var(--ds-danger)]",
                    )}
                  >
                    {entry.status === "ok"
                      ? t("settings:search.key_ok")
                      : t(`settings:search.key_fail_${entry.failCode ?? "other"}`)}
                  </span>
                </div>
                {/* Include raw underlying error on failure to distinguish timeout/TLS/DNS/5xx */}
                {entry.status === "fail" && entry.detail ? (
                  <div className="pl-5.5 font-mono text-mini break-all text-[var(--ds-text-secondary)]">
                    {entry.detail}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    ) : null;
  const resultCountField = (
    <SettingsField label={t("settings:search.result_count")} htmlFor={`${fieldId}-result-count`}>
      <Input
        id={`${fieldId}-result-count`}
        className="w-24"
        inputMode="numeric"
        value={numberText(draft.resultSize ?? settings.searchCommonOptions.resultSize)}
        onChange={(event) => patchDraft({ resultSize: Number(event.target.value) || 10 })}
      />
    </SettingsField>
  );

  return (
    <>
      <SettingsSplit
        scroll
        list={
          <div className="space-y-1">
          <div className="mb-3 rounded-md border border-border/60 bg-muted/20 px-3 py-2">
            <SettingsSwitchRow
              label={t("settings:search.custom_js_execution")}
              description={t("settings:search.custom_js_execution_hint")}
              checked={Boolean(settings.enableCustomJsExecution)}
              disabled={customJsSaving}
              onCheckedChange={(checked) => void setCustomJsExecution(checked)}
            />
          </div>
          <SettingsListAddButton label={t("settings:search.add")} onClick={addService} />
          {settings.searchServices.map((service, index) => (
            <SettingsListRow
              key={String(service.id ?? index)}
              id={String(service.id ?? index)}
              index={index}
              active={String(service.id) === String(draft.id)}
              onSelect={() => setSelectedId(String(service.id ?? ""))}
              onMove={moveSearchService}
              actions={[
                copyRowAction(() => copyServiceById(String(service.id ?? ""))),
                deleteRowAction(() => removeById(String(service.id ?? ""))),
              ]}
            >
              <span className="grid min-w-0 grid-cols-[34px_minmax(0,1fr)] items-center gap-3 text-left">
                <AIIcon
                  name={searchServiceLabelForType(textValue(service.type))}
                  size={30}
                  className="justify-self-start"
                />
                <span className="min-w-0">
                  <span className="flex items-center gap-1.5 truncate font-medium">
                    {(() => {
                      const type = String(service.type ?? "").toLowerCase();
                      const isPreset = type === "bing_local" || type === "rikkahub";
                      const passed =
                        isPreset || (service as Record<string, unknown>).testPassed === true;
                      return (
                        <span
                          aria-hidden
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            passed ? "bg-success" : "bg-muted-foreground/40",
                          )}
                          title={
                            passed
                              ? isPreset
                                ? t("settings:search.preset_ok")
                                : t("settings:search.passed")
                              : t("settings:search.not_passed")
                          }
                        />
                      );
                    })()}
                    <span className="truncate">
                      {textValue(service.name) ||
                        searchServiceLabelForType(textValue(service.type))}
                    </span>
                    {hasCustomServiceEndpoint(service as Record<string, unknown>) ? (
                      // Proxy indicator: shown when a custom endpoint URL is configured.
                      <span title={t("settings:search.relay_badge")}>
                        <Link2 aria-hidden className="size-3 shrink-0 text-muted-foreground" />
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {/* Never fall back to raw JSON when type is missing — it contains plaintext apiKey. */}
                    {textValue(service.type) || t("settings:search.field.custom")}
                  </span>
                </span>
              </span>
            </SettingsListRow>
          ))}
          </div>
        }
      >
        <div className="@container">
        <SettingsStack>
          <SettingsDetailHeader
            leading={<AIIcon name={searchServiceLabelForType(textValue(draft.type))} size={40} />}
            title={textValue(draft.name)}
            titlePlaceholder={searchServiceLabelForType(textValue(draft.type)) || t("settings:search.service_default")}
            titleLabel={t("settings:search.name")}
            onTitleCommit={(name) => patchDraft({ name })}
            description={textValue(draft.type) || t("settings:search.field.custom")}
            action={
              <Button variant="tertiary" size="compact" onClick={() => void test()} disabled={testing}>
                {testing ? <Loader2 className="animate-spin" /> : <Database />}
                {t("settings:search.test")}
              </Button>
            }
          />
          <section>
          <div className="grid gap-4 @xl:grid-cols-2">
            <SettingsField label={t("settings:search.type")} htmlFor={`${fieldId}-type`} className="@xl:col-span-2">
              <Select
                value={textValue(draft.type) || "tavily"}
                onValueChange={(type) => {
                  // Re-sync `name` whenever it was still the previous type's default label —
                  // that way the row icon and detail-pane logo follow the chosen type. Manual
                  // names (anything not matching the canonical label) are preserved.
                  const previousType = textValue(draft.type);
                  const previousLabel = searchServiceLabelForType(previousType);
                  const currentName = textValue(draft.name);
                  const isDefaultName =
                    !currentName || currentName === previousLabel || currentName === previousType;
                  patchDraft({
                    type,
                    name: isDefaultName ? searchServiceLabelForType(type) : currentName,
                    ...(type === "custom_js" && !textValue(draft.searchScript)
                      ? {
                          searchScript: DEFAULT_CUSTOM_JS_SEARCH_SCRIPT,
                          scrapeScript: DEFAULT_CUSTOM_JS_SCRAPE_SCRIPT,
                        }
                      : {}),
                  });
                  // Auto-expand Advanced settings when switching to searxng since its required URL lives there.
                  if (type === "searxng") setAdvancedOpen(true);
                }}
              >
                <SelectTrigger id={`${fieldId}-type`} className="w-60 max-w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SEARCH_SERVICE_CREATABLE_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      <span className="flex items-center gap-2">
                        <AIIcon
                          name={searchServiceLabelForType(type)}
                          size={16}
                          className="bg-transparent"
                        />
                        {searchServiceLabelForType(type)}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingsField>
            {textValue(draft.type) !== "searxng" && textValue(draft.type) !== "custom_js" ? (
              <SettingsField label="API Key" hint={t("settings:search.api_key_hint")} className="@xl:col-span-2">
                <SearchApiKeyList
                  value={textValue(draft.apiKey)}
                  onChange={(apiKey) => patchDraft({ apiKey })}
                  testEntries={keyTestEntries}
                />
              </SettingsField>
            ) : null}
            {textValue(draft.type) === "searxng" ? (
              <>
                <SettingsField label={t("settings:search.field.engines")} htmlFor={`${fieldId}-engines`}>
                  <Input
                    id={`${fieldId}-engines`}
                    value={textValue(draft.engines)}
                    onChange={(event) => patchDraft({ engines: event.target.value })}
                    placeholder="google,bing"
                  />
                </SettingsField>
                <SettingsField label={t("settings:search.field.language")} htmlFor={`${fieldId}-language`}>
                  <Input
                    id={`${fieldId}-language`}
                    value={textValue(draft.language)}
                    onChange={(event) => patchDraft({ language: event.target.value })}
                    placeholder="en"
                  />
                </SettingsField>
                <SettingsField label={t("settings:search.field.username")} htmlFor={`${fieldId}-username`}>
                  <Input
                    id={`${fieldId}-username`}
                    value={textValue(draft.username)}
                    onChange={(event) => patchDraft({ username: event.target.value })}
                  />
                </SettingsField>
                <SettingsField label={t("settings:search.field.password")} htmlFor={`${fieldId}-password`}>
                  <PasswordInput
                    id={`${fieldId}-password`}
                    value={textValue(draft.password)}
                    onChange={(password) => patchDraft({ password })}
                  />
                </SettingsField>
              </>
            ) : null}
            {textValue(draft.type) === "custom_js" ? (
              <>
                <SettingsField
                  label={t("settings:search.field.search_script")}
                  htmlFor={`${fieldId}-search-script`}
                  className="@xl:col-span-2"
                >
                  <Textarea
                    id={`${fieldId}-search-script`}
                    value={textValue(draft.searchScript)}
                    onChange={(event) => patchDraft({ searchScript: event.target.value })}
                    className="min-h-56 font-mono text-xs"
                    placeholder={
                      "async function search(query, resultSize) {\n  const res = await fetch('https://example.com/search?q=' + encodeURIComponent(query));\n  const data = await res.json();\n  return { items: data.results.map((r) => ({ title: r.title, url: r.url, text: r.snippet })) };\n}"
                    }
                  />
                </SettingsField>
                <SettingsField
                  label={t("settings:search.field.scrape_script")}
                  htmlFor={`${fieldId}-scrape-script`}
                  className="@xl:col-span-2"
                >
                  <Textarea
                    id={`${fieldId}-scrape-script`}
                    value={textValue(draft.scrapeScript)}
                    onChange={(event) => patchDraft({ scrapeScript: event.target.value })}
                    className="min-h-40 font-mono text-xs"
                    placeholder={
                      "async function scrape(urls) {\n  return { urls: await Promise.all(urls.map(async (url) => {\n    const res = await fetch(url);\n    return { url, content: await res.text() };\n  })) };\n}"
                    }
                  />
                </SettingsField>
              </>
            ) : null}
            {textValue(draft.type) === "custom_js" ? (
              // Custom JS shows result count directly (no URL field or search depth parameter).
              resultCountField
            ) : null}
          </div>
          {testPanel}
          {textValue(draft.type) !== "custom_js" ? (
            <SettingsAdvancedSection
              open={advancedOpen}
              onOpenChange={setAdvancedOpen}
              attention={
                // Highlight attention dot when a custom endpoint is configured or searxng's required URL is empty.
                hasCustomServiceEndpoint(draft) ||
                (textValue(draft.type) === "searxng" && !textValue(draft[customUrlFieldOf("searxng")]).trim())
              }
              className="mt-4"
            >
              <div className="grid gap-4 pt-2 @xl:grid-cols-2">
                {(() => {
                  // Unified endpoint URL field driven by the endpoint registry (required for searxng, optional
                  // for others, omitted for bing_local/custom_js) so preview matches resolveServiceEndpoint.
                  const type = textValue(draft.type);
                  if (!hasServiceEndpoint(type)) return null;
                  const field = customUrlFieldOf(type);
                  const raw = textValue(draft[field]).trim();
                  const official = serviceEndpointBase(type);
                  const preview = raw ? resolveServiceEndpoint(draft as Record<string, unknown>) : "";
                  const badScheme = raw.length > 0 && !/^https?:\/\//i.test(raw);
                  return (
                    <SettingsField
                      label={
                        type === "searxng"
                          ? `${t("settings:search.request_url")} — ${t("settings:search.request_url_required")}`
                          : t("settings:search.request_url")
                      }
                      htmlFor={`${fieldId}-request-url`}
                      className="@xl:col-span-2"
                    >
                      <Input
                        id={`${fieldId}-request-url`}
                        value={raw}
                        onChange={(event) => patchDraft({ [field]: event.target.value })}
                        placeholder={official || "https://search.example.com"}
                      />
                      <span
                        className={cn(
                          "block break-all text-xs",
                          badScheme ? "text-destructive" : "text-muted-foreground",
                        )}
                      >
                        {badScheme
                          ? t("settings:search.request_url_bad_scheme")
                          : preview
                            ? t("settings:search.request_url_preview", { endpoint: preview })
                            : official
                              ? t("settings:search.request_url_hint", { official })
                              : t("settings:search.request_url_hint_selfhost")}
                      </span>
                    </SettingsField>
                  );
                })()}
                {(() => {
                  // Search depth is shown only for registered services, matching backend request values.
                  const depthSpec = searchDepthSpecOf(textValue(draft.type));
                  if (!depthSpec) return null;
                  return (
                    <SettingsField label={t("settings:search.depth")} htmlFor={`${fieldId}-depth`}>
                      <Select
                        value={resolveSearchDepth(draft) ?? depthSpec.fallback}
                        onValueChange={(depth) => patchDraft({ depth })}
                      >
                        <SelectTrigger id={`${fieldId}-depth`} className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {depthSpec.values.map((value) => (
                            <SelectItem key={value} value={value}>
                              {t(`settings:search.field.depth_${value}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </SettingsField>
                  );
                })()}
                {resultCountField}
              </div>
            </SettingsAdvancedSection>
          ) : null}
          </section>
          <SettingsDetailFooter
            status={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
          />
        </SettingsStack>
        </div>
      </SettingsSplit>
    </>
  );
}
