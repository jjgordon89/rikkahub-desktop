// components/settings/providers/login-panel.tsx — Subscription provider (OAuth) login panel.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, ExternalLink, Loader2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Notice } from "~/components/ui/notice";
import { copyTextToClipboard } from "~/lib/clipboard";
import { isDesktopShell, openExternal } from "~/lib/external-link";
import api from "~/services/api";
import { onAppEvent, type ProviderAuthEventDto } from "~/services/app-events";
import { useSettingsStore } from "~/stores/app-store";
import { confirmDialog } from "~/stores/confirm-store";
import type { ProviderProfile, Settings } from "~/types";

/** Inline 3-state OAuth login panel for subscription providers (non-modal so users can view device codes).
 *  Credentials are never sent to the frontend; state arrives via SSE provider_auth events. */
export function ProviderLoginPanel({ provider }: { provider: ProviderProfile }) {
  const { t } = useTranslation();
  const setSettings = useSettingsStore((state) => state.setSettings);
  const [authEvent, setAuthEvent] = React.useState<ProviderAuthEventDto | null>(null);
  const [manualCode, setManualCode] = React.useState("");
  const [textInput, setTextInput] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const signedIn = provider.oauthStatus?.signedIn === true;
  const inProgress = authEvent != null && !["success", "error", "cancelled"].includes(authEvent.phase);

  // Recover the latest in-flight attempt frame on mount so page reloads or provider switches don't lose state.
  // Only populates an in-flight frame, never clears it (terminal clearing is driven by SSE or polling).
  const providerIdRef = React.useRef(provider.id);
  providerIdRef.current = provider.id;
  const syncLoginStatus = React.useCallback(async () => {
    const providerId = provider.id;
    try {
      const status = await api.get<{ inProgress: boolean; event: ProviderAuthEventDto | null }>(
        "settings/provider/oauth/status",
        { searchParams: { providerId } },
      );
      // Ignore stale response if the user switched providers while the request was in flight.
      if (providerIdRef.current !== providerId) return;
      if (status.inProgress && status.event) setAuthEvent(status.event);
    } catch {
      // Non-fatal: subsequent SSE frames will still drive the panel.
    }
  }, [provider.id]);

  React.useEffect(() => {
    setAuthEvent(null);
    void syncLoginStatus();
  }, [syncLoginStatus]);

  // Fetch authoritative server settings into the store. Shared by post-login polling and post-logout
  // self-healing in case an SSE settings/provider_auth frame was dropped.
  const syncSettingsTruth = React.useCallback(async () => {
    const fresh = await api.get<Settings>("settings");
    setSettings(fresh);
  }, [setSettings]);

  // Poll /status every 2s while a login attempt is in progress as a fallback if SSE drops while
  // the user authorizes in the system browser. Once no attempt is active, sync settings truth to reconcile signedIn.
  const signedInRef = React.useRef(signedIn);
  signedInRef.current = signedIn;
  const authEventRef = React.useRef(authEvent);
  authEventRef.current = authEvent;
  React.useEffect(() => {
    if (!inProgress) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void (async () => {
        if (cancelled) return;
        try {
          const status = await api.get<{ inProgress: boolean; event: ProviderAuthEventDto | null }>(
            "settings/provider/oauth/status",
            { searchParams: { providerId: provider.id } },
          );
          if (cancelled) return;
          // Already signed in via settings truth: clear progress frame.
          if (signedInRef.current) { setAuthEvent(null); return; }
          if (status.inProgress && status.event) {
            setAuthEvent(status.event);
          } else if (!status.inProgress) {
            // Attempt ended: sync settings truth so a dropped SSE frame doesn't leave signedIn stale.
            await syncSettingsTruth();
            if (cancelled) return;
            const current = authEventRef.current;
            if (current != null && !["success", "error", "cancelled"].includes(current.phase)) {
              setAuthEvent(null);
            }
          }
        } catch {
          // Ignore transient poll errors; next tick will retry.
        }
      })();
    }, 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [inProgress, provider.id, syncSettingsTruth]);

  // Reconcile stale non-terminal frames whenever oauthStatus.signedIn flips (e.g. if an SSE success
  // frame was dropped). Read current frame via ref so toast side-effects stay outside setState.
  const lastSignedInRef = React.useRef(signedIn);
  React.useEffect(() => {
    if (lastSignedInRef.current === signedIn) return;
    lastSignedInRef.current = signedIn;
    const current = authEventRef.current;
    if (current == null || ["success", "error", "cancelled"].includes(current.phase)) return;
    if (signedIn) toast.success(t("settings:providers.oauth.success"));
    setAuthEvent(null);
  }, [signedIn, t]);

  // Auto-open the authorization URL in the system browser on desktop when first received
  // (for browser login or prefilled device-code autoOpenUrl; plain device-code URLs wait for user click).
  const openedAuthUrlRef = React.useRef<string | null>(null);
  React.useEffect(() => {
    const off = onAppEvent("provider_auth", (event) => {
      if (event.providerId !== provider.id) return;
      setAuthEvent(event);
      const urlToOpen = event.phase === "waiting_browser"
        ? event.authUrl
        : event.phase === "waiting_device_code"
          ? event.deviceCode?.autoOpenUrl
          : undefined;
      if (urlToOpen && openedAuthUrlRef.current !== urlToOpen) {
        openedAuthUrlRef.current = urlToOpen;
        if (isDesktopShell()) void openExternal(urlToOpen);
      }
      if (event.phase === "success") {
        toast.success(t("settings:providers.oauth.success"));
        setAuthEvent(null);
      } else if (event.phase === "error") {
        toast.error(event.message || t("settings:providers.oauth.error"));
        setAuthEvent(null);
      } else if (event.phase === "cancelled") {
        toast.info(event.message || t("settings:providers.oauth.cancelled"));
        setAuthEvent(null);
      }
    });
    return off;
  }, [provider.id, t]);

  // start returns once the attempt is registered (flow runs in background via SSE); submitting only guards that call.
  const start = async () => {
    setSubmitting(true);
    try {
      await api.post("settings/provider/oauth/start", { providerId: provider.id });
    } catch (error) {
      // Show a friendly i18n message for "already in progress"; keep raw message for other errors.
      const message = (error as Error).message;
      toast.error(/already in progress/i.test(message) ? t("settings:providers.oauth.already_in_progress") : message);
      // Failure may be due to an existing server-side attempt; sync view with server status.
      await syncLoginStatus();
    } finally {
      setSubmitting(false);
    }
  };
  const submitMethod = async (methodId: string) => {
    setSubmitting(true);
    try {
      await api.post("settings/provider/oauth/manual-code", { providerId: provider.id, input: methodId });
    } catch (error) {
      toast.error((error as Error).message);
      // Keep current phase on error so the user can see it and retry.
    } finally {
      setSubmitting(false);
    }
  };
  const cancel = async () => {
    try {
      await api.post("settings/provider/oauth/cancel", { providerId: provider.id });
    } catch (error) {
      toast.error((error as Error).message);
      return;
    }
    setAuthEvent(null);
  };
  const logout = async () => {
    const ok = await confirmDialog({ title: t("settings:providers.oauth.logout"), description: t("settings:providers.oauth.logout_confirm") });
    if (!ok) return;
    try {
      await api.post("settings/provider/oauth/logout", { providerId: provider.id });
      toast.success(t("settings:providers.oauth.logout_success"));
    } catch (error) {
      toast.error((error as Error).message);
      return;
    }
    // Sync settings truth after logout in case the SSE settings frame is dropped.
    try { await syncSettingsTruth(); } catch { /* best-effort fallback */ }
  };
  const submitManualCode = async () => {
    if (!manualCode.trim()) return;
    try {
      await api.post("settings/provider/oauth/manual-code", { providerId: provider.id, input: manualCode.trim() });
      setManualCode("");
    } catch (error) {
      toast.error((error as Error).message);
    }
  };
  // waiting_input (e.g. Copilot enterprise domain): empty string is valid (means default).
  const submitTextInput = async () => {
    setSubmitting(true);
    try {
      await api.post("settings/provider/oauth/manual-code", { providerId: provider.id, input: textInput.trim() });
      setTextInput("");
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setSubmitting(false);
    }
  };
  const copy = async (text: string) => {
    try {
      await copyTextToClipboard(text);
      toast.success(t("settings:providers.oauth.copied"));
    } catch {
      toast.error(t("settings:providers.oauth.copy_failed"));
    }
  };

  // Workspace-only subscriptions (Claude Pro/Max): show compliance notice in all states.
  const workspaceOnlyWarning =
    provider.oauthStatus?.chatCapable === false ? (
      <Notice tone="warning" icon={<TriangleAlert />}>
        <div className="text-sm font-medium">{t("settings:providers.oauth.workspace_only_title")}</div>
        <p className="mt-1 text-[var(--ds-text-secondary)]">{t("settings:providers.oauth.workspace_only_note")}</p>
        <a
          href="https://code.claude.com/docs/en/legal-and-compliance"
          target="_blank"
          rel="noreferrer"
          className="mt-1.5 inline-flex items-center gap-1 font-medium underline underline-offset-2 hover:opacity-80"
        >
          {t("settings:providers.oauth.legal_link")}
          <ExternalLink className="size-3" />
        </a>
      </Notice>
    ) : null;

  if (signedIn) {
    return (
      <>
        {workspaceOnlyWarning}
        <Notice
          tone="success"
          icon={<CheckCircle2 />}
          action={
            <Button variant="tertiary" size="compact" onClick={() => void logout()}>
              {t("settings:providers.oauth.logout")}
            </Button>
          }
        >
          <div className="text-sm font-medium">{t("settings:providers.oauth.signed_in")}</div>
          <div className="mt-0.5 space-y-0.5 text-[var(--ds-text-secondary)]">
            {provider.oauthStatus?.accountId ? <div>{t("settings:providers.oauth.account", { id: provider.oauthStatus.accountId })}</div> : null}
            {provider.oauthStatus?.signedInAt ? <div>{t("settings:providers.oauth.signed_in_at", { time: new Date(provider.oauthStatus.signedInAt).toLocaleString() })}</div> : null}
          </div>
        </Notice>
      </>
    );
  }

  if (inProgress && authEvent) {
    return (
      <>
        {workspaceOnlyWarning}
        <div className="rounded-md border px-3 py-3">
        <div className="flex items-center gap-2 text-sm font-medium">
          <Loader2 className="size-4 animate-spin" />
          {authEvent.phase === "select_method" && t("settings:providers.oauth.select_method")}
          {authEvent.phase === "waiting_input" && t("settings:providers.oauth.waiting_input")}
          {authEvent.phase === "waiting_browser" && t("settings:providers.oauth.waiting_browser")}
          {authEvent.phase === "waiting_device_code" &&
            (authEvent.deviceCode?.autoOpenUrl
              ? t("settings:providers.oauth.waiting_browser")
              : t("settings:providers.oauth.waiting_device_code"))}
          {authEvent.phase === "exchanging" && t("settings:providers.oauth.exchanging")}
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {authEvent.phase === "waiting_input" ? (
            <div className="w-full space-y-2">
              {authEvent.message ? <p className="text-xs text-muted-foreground">{authEvent.message}</p> : null}
              <div className="flex gap-2">
                <Input
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  placeholder={authEvent.placeholder ?? ""}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !submitting) void submitTextInput();
                  }}
                />
                <Button size="sm" onClick={() => void submitTextInput()} disabled={submitting}>
                  {t("settings:providers.oauth.text_input_submit")}
                </Button>
              </div>
            </div>
          ) : null}
          {authEvent.phase === "select_method" && authEvent.methods ? (
            authEvent.methods.map((method) => (
              <Button key={method.id} variant="tertiary" size="compact" onClick={() => void submitMethod(method.id)} disabled={submitting}>
                {t(method.labelKey)}
              </Button>
            ))
          ) : null}
          <Button variant="ghost" size="sm" onClick={() => void cancel()}>
            {t("settings:providers.oauth.cancel")}
          </Button>
        </div>
        {authEvent.phase === "waiting_browser" && authEvent.authUrl ? (
          <div className="mt-3 space-y-2">
            <div className="flex gap-2">
              <Button variant="tertiary" size="compact" onClick={() => void openExternal(authEvent.authUrl!)}>
                <ExternalLink className="mr-1 size-3" />
                {t("settings:providers.oauth.open_browser")}
              </Button>
              <Button variant="tertiary" size="compact" onClick={() => void copy(authEvent.authUrl!)}>
                {t("settings:providers.oauth.copy_url")}
              </Button>
            </div>
            <div className="space-y-1">
              <p className="text-xs text-muted-foreground">{t("settings:providers.oauth.manual_code_hint")}</p>
              <div className="flex gap-2">
                <Input value={manualCode} onChange={(e) => setManualCode(e.target.value)} placeholder={t("settings:providers.oauth.manual_code_placeholder")} className="font-mono text-xs" />
                <Button size="sm" onClick={() => void submitManualCode()} disabled={!manualCode.trim()}>
                  {t("settings:providers.oauth.manual_code_submit")}
                </Button>
              </div>
            </div>
          </div>
        ) : null}
        {authEvent.phase === "waiting_device_code" && authEvent.deviceCode ? (
          authEvent.deviceCode.autoOpenUrl ? (
            // Prefilled URL (Kimi/Grok): primary action opens auth page; code shown as fallback.
            <div className="mt-3 space-y-2">
              <div className="flex gap-2">
                <Button variant="tertiary" size="compact" onClick={() => void openExternal(authEvent.deviceCode!.verificationUri)}>
                  <ExternalLink className="mr-1 size-3" />
                  {t("settings:providers.oauth.open_auth_page")}
                </Button>
                <Button variant="tertiary" size="compact" onClick={() => void copy(authEvent.deviceCode!.verificationUri)}>
                  {t("settings:providers.oauth.copy_url")}
                </Button>
              </div>
              <div className="flex items-center gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2">
                <span className="text-xs text-muted-foreground">{t("settings:providers.oauth.device_code_fallback_hint")}</span>
                <span className="font-mono text-lg font-bold tracking-widest">{authEvent.deviceCode.userCode}</span>
                <Button variant="ghost" size="sm" onClick={() => void copy(authEvent.deviceCode!.userCode)}>
                  {t("settings:providers.oauth.copy_code")}
                </Button>
              </div>
              {authEvent.deviceCode.expiresInSeconds ? (
                <p className="text-xs text-muted-foreground">{t("settings:providers.oauth.device_code_expires", { minutes: Math.ceil(authEvent.deviceCode.expiresInSeconds / 60) })}</p>
              ) : null}
            </div>
          ) : (
            // Bare URL (Copilot / ChatGPT device code): show large code for manual entry.
            <div className="mt-3 space-y-2">
              <div className="flex items-center gap-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-on-surface)] px-3 py-2">
                <span className="font-mono text-2xl font-bold tracking-widest">{authEvent.deviceCode.userCode}</span>
                <Button variant="ghost" size="sm" onClick={() => void copy(authEvent.deviceCode!.userCode)}>
                  {t("settings:providers.oauth.copy_code")}
                </Button>
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="break-all">{authEvent.deviceCode.verificationUri}</span>
                <Button variant="tertiary" size="compact" onClick={() => void openExternal(authEvent.deviceCode!.verificationUri)}>
                  <ExternalLink className="size-3" />
                </Button>
              </div>
              {authEvent.deviceCode.expiresInSeconds ? (
                <p className="text-xs text-muted-foreground">{t("settings:providers.oauth.device_code_expires", { minutes: Math.ceil(authEvent.deviceCode.expiresInSeconds / 60) })}</p>
              ) : null}
            </div>
          )
        ) : null}
        </div>
      </>
    );
  }

  return (
    <>
      {workspaceOnlyWarning}
      <div className="rounded-md border border-dashed px-3 py-3">
        <p className="text-sm text-muted-foreground">{t("settings:providers.oauth.not_signed_in")}</p>
        <Button size="sm" className="mt-2" onClick={() => void start()} disabled={submitting}>
          {submitting ? <Loader2 className="mr-1 size-4 animate-spin" /> : null}
          {t("settings:providers.oauth.login")}
        </Button>
      </div>
    </>
  );
}
