// components/settings/proxy.tsx — Network › Proxy and Network › Port & Request pages.
// Both write to settings/proxy using backend field-level merge, each submitting only its own fields.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff, Loader2, RefreshCw, RotateCcw, Zap } from "lucide-react";
import type { ProxyConfig, ProxyMode, Settings } from "~/types";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Notice } from "~/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { isTauriEnvironment } from "~/lib/system-info";
import api from "~/services/api";
import { cn } from "~/lib/utils";
import {
  SettingsField,
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  SettingsStack,
} from "~/components/settings/shared";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";

interface ProxyStatus {
  activeUrl: string | null;
  source: "manual" | "system" | "env" | "none";
  detectedSystemProxy: string | null;
  // Current mode and container flag from proxyStatusPayload. containerMode=true locks mode=env read-only.
  mode: ProxyMode;
  containerMode: boolean;
  // Actual listening port (may differ from preferredPort if incremented), shown in Port card
  runningPort: number | null;
  // Platform default port from proxyStatusPayload (single source of truth for descriptions/placeholders)
  defaultPort: number;
  // Brand default User-Agent from proxyStatusPayload (used as placeholder and reset target).
  defaultUserAgent: string;
}

function isValidProxyUrl(url: string): boolean {
  // Accepts "host:port", "http://host:port", or "https://..."; prepends scheme before WHATWG URL validation
  // to match backend composeProxyUrl.
  const withScheme = /^https?:\/\//i.test(url) ? url : `http://${url}`;
  try {
    const u = new URL(withScheme);
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
  } catch {
    return false;
  }
}

// Status dot on the Network sidebar nav item: green = proxy active, gray = direct.
// Polls independently (backend status endpoint has TTL cache).
export function ProxyNavDot() {
  const { t } = useTranslation();
  const [st, setSt] = React.useState<{ activeUrl: string | null } | null>(null);
  React.useEffect(() => {
    const refresh = async () => {
      try {
        const s = await api.get<{ activeUrl: string | null }>("settings/proxy/status");
        setSt({ activeUrl: s.activeUrl });
      } catch {
        // Stay silent and hide dot if backend is unreachable
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 3_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!st) return null;
  const cls = st.activeUrl ? "bg-success" : "bg-muted-foreground/30";
  const tip = st.activeUrl
    ? t("settings:proxy.nav_status_proxy", { url: st.activeUrl })
    : t("settings:proxy.nav_status_direct");
  return <span className={`ml-auto size-2 shrink-0 rounded-full ${cls}`} title={tip} />;
}

// Test URL is a UI-only preference persisted in localStorage (excluded from settings/backups).
const PROXY_TEST_URL_KEY = "rikkahub:proxy-test-url";
const DEFAULT_PROXY_TEST_URL = "https://www.gstatic.com/generate_204";

type ProxyFields = Pick<ProxyConfig, "mode" | "url" | "username" | "password" | "bypassRules">;
type ProxySaveResult = { config: ProxyConfig } & ProxyStatus;

function proxyFieldsOf(config: ProxyConfig): ProxyFields {
  return {
    mode: config.mode,
    url: config.url,
    username: config.username,
    password: config.password,
    bypassRules: config.bypassRules,
  };
}

function statusOf(result: ProxySaveResult): ProxyStatus {
  return {
    activeUrl: result.activeUrl,
    source: result.source,
    detectedSystemProxy: result.detectedSystemProxy,
    mode: result.mode,
    containerMode: result.containerMode,
    runningPort: result.runningPort,
    defaultPort: result.defaultPort,
    defaultUserAgent: result.defaultUserAgent,
  };
}

/**
 * Live proxy runtime status (active proxy, containerMode, port, default UA). Fetches on mount
 * and polls every 3s (backend caches system proxy for 2s). setStatus applies save responses immediately.
 */
function useProxyStatus() {
  const [status, setStatus] = React.useState<ProxyStatus | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const next = await api.get<ProxyStatus>("settings/proxy/status");
        if (!cancelled) setStatus(next);
      } catch (err) {
        console.warn("[proxy] failed to load status", err);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 3_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);
  return { status, setStatus };
}

/** Shared save helper: POSTs only fields owned by this page (backend merges), with optimistic store update. */
async function saveProxyFields(fields: Partial<ProxyConfig>): Promise<ProxySaveResult> {
  const result = await api.post<ProxySaveResult>("settings/proxy", fields);
  patchSettingsLocal({ proxyConfig: result.config });
  return result;
}

/** Network › Proxy: mode, manual address/auth, bypass rules, active proxy, connectivity test. */
export function ProxySection({ settings }: { settings: Settings; onSettings: (settings: Settings) => void }) {
  const { t } = useTranslation();
  const addressId = React.useId();
  const modeId = React.useId();
  const bypassId = React.useId();
  const usernameId = React.useId();
  const passwordId = React.useId();
  const { status, setStatus } = useProxyStatus();

  const initial = proxyFieldsOf(settings.proxyConfig);
  const [draft, setDraft] = React.useState<ProxyFields>(initial);
  const [showPassword, setShowPassword] = React.useState(false);
  const [detecting, setDetecting] = React.useState(false);
  const [testing, setTesting] = React.useState(false);
  const [testUrl, setTestUrl] = React.useState<string>(() => {
    try {
      return window.localStorage.getItem(PROXY_TEST_URL_KEY) || DEFAULT_PROXY_TEST_URL;
    } catch {
      return DEFAULT_PROXY_TEST_URL;
    }
  });
  const updateTestUrl = React.useCallback((v: string) => {
    setTestUrl(v);
    try { window.localStorage.setItem(PROXY_TEST_URL_KEY, v); } catch { /* Private mode / SSR */ }
  }, []);
  const [testResult, setTestResult] = React.useState<{ ok: boolean; status?: number; latencyMs?: number; error?: string } | null>(null);

  // R8-2: Debounced autosave via shared hook (preserves keystrokes during save window).
  const autosave = useAutosaveDraft(
    async () => {
      // P0-2: Reject SOCKS proxies before saving in manual mode (Bun fetch silently drops SOCKS).
      // Throwing surfaces a save error instead of "Saved"; editing the URL re-dirties and retries.
      if (draft.mode === "manual") {
        const trimmedUrl = draft.url.trim();
        if (/^socks/i.test(trimmedUrl)) throw new Error(t("settings:proxy.socks_not_supported"));
        if (trimmedUrl && !isValidProxyUrl(trimmedUrl)) throw new Error(t("settings:proxy.url_invalid"));
      }
      setStatus(statusOf(await saveProxyFields(draft)));
    },
    {
      delayMs: 600,
      onSaveError: (error) =>
        toast.error(error instanceof Error ? error.message : t("settings:proxy.save_failed")),
    },
  );

  React.useEffect(() => {
    // Only adopt the settings-prop value when the user isn't mid-edit. Without this guard,
    // a save round-trip races with continued typing: the SSE push of the (older) saved
    // value arrives a few ms after the user has typed another character, and naively
    // resetting `draft` from `initial` would wipe those new keystrokes.
    if (autosave.isDirty()) return;
    setDraft(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.mode, initial.url, initial.username, initial.password, initial.bypassRules]);

  const patch = (next: Partial<ProxyFields>) => {
    autosave.markDirty();
    setDraft((prev) => ({ ...prev, ...next }));
  };

  const detectSystemProxy = async () => {
    setDetecting(true);
    try {
      const result = await api.post<{ detected: string | null; pac: string | null }>(
        "settings/proxy/detect",
        {},
      );
      if (result.detected) {
        patch({ url: result.detected });
        toast.success(t("settings:proxy.detected_filled", { url: result.detected }));
      } else if (result.pac) {
        // System only has a PAC script (unsupported); guide user to enter manual proxy port.
        toast.message(t("settings:proxy.pac_detected"), {
          description: t("settings:proxy.pac_detected_desc"),
        });
      } else {
        toast.message(t("settings:proxy.none_detected"), {
          description: t("settings:proxy.none_detected_desc"),
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:proxy.detect_failed"));
    } finally {
      setDetecting(false);
    }
  };

  const testProxy = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.post<{ ok: boolean; status?: number; latencyMs?: number; error?: string }>(
        "settings/proxy/test",
        { url: testUrl.trim() },
      );
      setTestResult(result);
    } catch (e) {
      setTestResult({ ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const activeDisplay = status?.activeUrl
    ? status.source === "system"
      ? t("settings:proxy.active_from_system", { url: status.activeUrl })
      : status.source === "env"
        ? t("settings:proxy.active_from_env", { url: status.activeUrl })
        : status.activeUrl
    : t("settings:proxy.not_active");

  return (
    <SettingsStack>
      <SettingsGroup
        title={t("settings:proxy.http_title")}
        action={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
        fields
      >
        <SettingsRows className="-mt-3">
          <SettingsRow
            label={t("settings:proxy.mode")}
            htmlFor={modeId}
            description={t(`settings:proxy.mode_${draft.mode}_desc`)}
            control={
              <Select
                value={draft.mode}
                onValueChange={(v) => patch({ mode: v as ProxyMode })}
                disabled={status?.containerMode === true}
              >
                <SelectTrigger id={modeId} className="w-60 max-w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent position="popper" sideOffset={4}>
                  <SelectItem value="auto">{t("settings:proxy.mode_auto")}</SelectItem>
                  <SelectItem value="manual">{t("settings:proxy.mode_manual")}</SelectItem>
                  <SelectItem value="direct">{t("settings:proxy.mode_direct")}</SelectItem>
                  <SelectItem value="env">{t("settings:proxy.mode_env")}</SelectItem>
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label={t("settings:proxy.current")}
            control={
              <span className="max-w-72 truncate font-mono text-xs text-[var(--ds-text-primary)]" title={activeDisplay}>
                {activeDisplay}
              </span>
            }
          />
        </SettingsRows>
        {draft.mode === "env" && status?.containerMode === false && (
          <Notice tone="warning">{t("settings:proxy.env_desktop_hint")}</Notice>
        )}

        {status?.containerMode && (
          <Notice>{t("settings:proxy.container_mode_desc")}</Notice>
        )}

        {draft.mode === "manual" && (
          <>
            <SettingsField label={t("settings:proxy.address")} htmlFor={addressId}>
              <div className="flex gap-2">
                <Input
                  id={addressId}
                  className="flex-1"
                  value={draft.url}
                  onChange={(event) => patch({ url: event.target.value })}
                  placeholder={t("settings:proxy.address_ph")}
                />
                <Button
                  type="button"
                  variant="tertiary"
                  size="compact"
                  className="shrink-0"
                  onClick={() => void detectSystemProxy()}
                  disabled={detecting}
                >
                  {detecting ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
                  {t("settings:proxy.detect")}
                </Button>
              </div>
            </SettingsField>

            <div className="grid grid-cols-2 gap-3">
              <SettingsField
                htmlFor={usernameId}
                label={
                  <>
                    {t("settings:proxy.username")}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">{t("settings:proxy.optional")}</span>
                  </>
                }
              >
                <Input
                  id={usernameId}
                  value={draft.username}
                  onChange={(event) => patch({ username: event.target.value })}
                  placeholder={t("settings:proxy.username_ph")}
                  autoComplete="off"
                />
              </SettingsField>
              <SettingsField
                htmlFor={passwordId}
                label={
                  <>
                    {t("settings:proxy.password")}
                    <span className="ml-1 text-xs font-normal text-muted-foreground">{t("settings:proxy.optional")}</span>
                  </>
                }
              >
                <div className="relative">
                  <Input
                    id={passwordId}
                    type={showPassword ? "text" : "password"}
                    value={draft.password}
                    onChange={(event) => patch({ password: event.target.value })}
                    placeholder={t("settings:proxy.password_ph")}
                    autoComplete="off"
                    className="pr-9"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((value) => !value)}
                    aria-label={showPassword ? t("settings:proxy.hide_password") : t("settings:proxy.show_password")}
                    title={showPassword ? t("settings:proxy.hide_password") : t("settings:proxy.show_password")}
                    className="absolute right-2 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-muted"
                  >
                    {showPassword ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </button>
                </div>
              </SettingsField>
            </div>
          </>
        )}

        {(draft.mode === "auto" || draft.mode === "manual") && (
          <SettingsField
            label={t("settings:proxy.bypass_rules")}
            htmlFor={bypassId}
            hint={t("settings:proxy.bypass_rules_desc")}
          >
            <Input
              id={bypassId}
              value={draft.bypassRules}
              onChange={(e) => patch({ bypassRules: e.target.value })}
              placeholder={t("settings:proxy.bypass_rules_placeholder")}
            />
          </SettingsField>
        )}

        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Input
              aria-label={t("settings:proxy.test")}
              value={testUrl}
              onChange={(e) => updateTestUrl(e.target.value)}
              placeholder={DEFAULT_PROXY_TEST_URL}
              className="flex-1"
            />
            <Button
              type="button"
              variant="tertiary"
              size="compact"
              className="shrink-0"
              onClick={() => void testProxy()}
              disabled={testing || !status?.activeUrl}
            >
              {testing ? <Loader2 className="size-4 animate-spin" /> : <Zap className="size-4" />}
              {t("settings:proxy.test")}
            </Button>
          </div>
          {testResult && (
            <div className={cn("text-xs", testResult.ok ? "text-[var(--ds-success)]" : "text-[var(--ds-danger)]")}>
              {testResult.ok
                ? t("settings:proxy.test_ok", { latency: testResult.latencyMs ?? 0 })
                : `${t("settings:proxy.test_fail")}${testResult.error ? `: ${testResult.error}` : ""}`}
            </div>
          )}
        </div>
      </SettingsGroup>
    </SettingsStack>
  );
}

function parsePort(raw: string): number | null | "invalid" {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : "invalid";
}

/** Network › Port & Request: server port (requires restart) and outbound User-Agent. */
export function PortRequestSection({ settings }: { settings: Settings; onSettings: (settings: Settings) => void }) {
  const { t } = useTranslation();
  const uaId = React.useId();
  const portId = React.useId();
  const { status, setStatus } = useProxyStatus();
  // Disable port input until status loads and confirms we are not in container mode.
  const portLocked = status === null || status.containerMode;

  // ── Server Port ───────────────────────────────────────────────────────
  // Startup-only setting (requires restart); 600ms debounced autosave via settings/port.
  const initialPort = settings.preferredPort ?? null;
  const [portDraft, setPortDraft] = React.useState<string>(initialPort == null ? "" : String(initialPort));
  const portAutosave = useAutosaveDraft(
    async () => {
      const parsed = parsePort(portDraft);
      if (parsed === "invalid") throw new Error(t("settings:proxy.port_invalid"));
      await api.post<{ preferredPort: number | null }>("settings/port", { port: parsed });
      patchSettingsLocal({ preferredPort: parsed });
    },
    {
      delayMs: 600,
      onSaveError: (error) =>
        toast.error(error instanceof Error ? error.message : t("settings:proxy.port_save_failed")),
    },
  );
  React.useEffect(() => {
    // Don't let SSE echo overwrite while the user is typing.
    if (portAutosave.isDirty()) return;
    setPortDraft(initialPort == null ? "" : String(initialPort));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPort]);

  // ── User-Agent ───────────────────────────────────────────────────────
  // Lives in proxyConfig, but this page only submits userAgent (backend merges).
  const initialUa = settings.proxyConfig.userAgent ?? "";
  const [uaDraft, setUaDraft] = React.useState(initialUa);
  const uaAutosave = useAutosaveDraft(
    async () => {
      setStatus(statusOf(await saveProxyFields({ userAgent: uaDraft })));
    },
    {
      delayMs: 600,
      onSaveError: (error) =>
        toast.error(error instanceof Error ? error.message : t("settings:proxy.save_failed")),
    },
  );
  React.useEffect(() => {
    if (uaAutosave.isDirty()) return;
    setUaDraft(initialUa);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialUa]);
  const patchUa = (value: string) => {
    uaAutosave.markDirty();
    setUaDraft(value);
  };

  // ── Restart Now (Tauri desktop only) ──────────────────────────────────
  // Order matters: 1) load relaunch plugin first, 2) flush pending port draft,
  // 3) POST app/shutdown so backend releases port & data lock cleanly, 4) relaunch.
  const isTauri = isTauriEnvironment();
  const [restarting, setRestarting] = React.useState(false);
  const restartApp = async () => {
    setRestarting(true);
    try {
      const { relaunch } = await import("@tauri-apps/plugin-process");
      if (portAutosave.isDirty()) {
        // Validate port draft before restarting so invalid ports don't trigger a wasted restart.
        if (parsePort(portDraft) === "invalid") {
          toast.error(t("settings:proxy.port_invalid"));
          setRestarting(false);
          return;
        }
        await portAutosave.saveNow({ force: true });
      }
      try {
        await api.post("app/shutdown", {});
      } catch {
        // Shutdown request may disconnect as the server exits; proceed with relaunch.
      }
      await new Promise((resolve) => window.setTimeout(resolve, 600));
      await relaunch();
    } catch (err) {
      setRestarting(false);
      toast.error(t("settings:proxy.restart_failed"));
      console.warn("[port] restart failed", err);
    }
  };

  return (
    <SettingsStack>
      <SettingsGroup
        title={t("settings:proxy.port_title")}
        description={t("settings:proxy.port_desc", { port: status?.defaultPort ?? "…" })}
        action={<AutosaveStatusRow status={portAutosave.status} onRetry={() => void portAutosave.saveNow()} />}
        fields
      >
        <SettingsRows className="-mt-3">
          <SettingsRow
            label={t("settings:proxy.port_number")}
            htmlFor={portId}
            description={
              status?.runningPort != null
                ? t("settings:proxy.port_running", { port: status.runningPort })
                : t("settings:proxy.port_number_hint", { port: status?.defaultPort ?? "…" })
            }
            control={
              <Input
                id={portId}
                className="w-28"
                type="number"
                inputMode="numeric"
                disabled={portLocked}
                value={portDraft}
                onChange={(event) => {
                  portAutosave.markDirty();
                  setPortDraft(event.target.value);
                }}
                placeholder={status?.defaultPort != null ? String(status.defaultPort) : ""}
                min={1}
                max={65535}
                step={1}
              />
            }
          />
        </SettingsRows>
        {status?.containerMode ? (
          <div className="text-xs text-[var(--ds-text-secondary)]">{t("settings:proxy.port_container_locked")}</div>
        ) : status ? (
          <Notice
            tone="warning"
            action={
              isTauri ? (
                <Button type="button" variant="tertiary" size="compact" onClick={() => void restartApp()} disabled={restarting}>
                  {restarting ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                  {t("settings:proxy.restart_now")}
                </Button>
              ) : undefined
            }
          >
            {t("settings:proxy.port_restart_note")}
          </Notice>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        title={t("settings:proxy.ua_title")}
        description={t("settings:proxy.ua_desc")}
        action={<AutosaveStatusRow status={uaAutosave.status} onRetry={() => void uaAutosave.saveNow()} />}
        fields
      >
        <SettingsField
          label={t("settings:proxy.ua_label")}
          htmlFor={uaId}
          trailing={
            uaDraft ? (
              <Button type="button" variant="ghost" size="compact" onClick={() => patchUa("")}>
                <RotateCcw />
                {t("settings:proxy.ua_reset")}
              </Button>
            ) : null
          }
        >
          <Input
            id={uaId}
            className="font-mono text-sm"
            value={uaDraft}
            onChange={(event) => patchUa(event.target.value)}
            placeholder={status?.defaultUserAgent ?? ""}
            autoComplete="off"
            spellCheck={false}
          />
        </SettingsField>
      </SettingsGroup>
    </SettingsStack>
  );
}
