// components/exposed-banner.tsx — Warning banner when exposed externally without a password
//
// Surfaces a top warning banner with a link to set a password when the server is reachable
// outside localhost without web auth enabled (e.g. Docker / reverse proxy).
//
// Shown only when web-auth is disabled AND context is insecure (plain HTTP IP) or non-localhost hostname.
// Dismissible for the current session only (not persisted, since the risk remains).

import * as React from "react";
import { TriangleAlert, X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { SettingsLink } from "~/components/settings/settings-link";
import { fetchWebAuthStatus } from "~/services/api";
import { Button } from "~/components/ui/button";

function isLocalhostHost(): boolean {
  if (typeof window === "undefined") return true;
  // IPv6 loopback hostname includes brackets ("[::1]"), which is also localhost.
  const host = window.location.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

/** Whether the server may be reachable outside localhost (insecure context or non-loopback hostname). */
function isPotentiallyExposed(): boolean {
  if (typeof window === "undefined") return false;
  return window.isSecureContext === false || !isLocalhostHost();
}

export function ExposedBanner() {
  const { t } = useTranslation();
  const [visible, setVisible] = React.useState(false);
  const [dismissed, setDismissed] = React.useState(false);

  React.useEffect(() => {
    if (!isPotentiallyExposed()) return;
    let cancelled = false;
    fetchWebAuthStatus()
      .then((status) => {
        if (!cancelled && !status.enabled) setVisible(true);
      })
      .catch(() => {
        // Probe failed (e.g. transient network error) -> do not show to avoid false positives.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!visible || dismissed) return null;

  return (
    <div className="flex items-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      <TriangleAlert className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">{t("exposed_banner.message")}</span>
      <Button asChild size="sm" variant="outline" className="shrink-0">
        <SettingsLink search="?section=data&sub=server">{t("exposed_banner.action")}</SettingsLink>
      </Button>
      <button
        type="button"
        aria-label={t("exposed_banner.dismiss")}
        title={t("exposed_banner.dismiss")}
        className="shrink-0 rounded p-1 hover:bg-amber-200/60 dark:hover:bg-amber-900/60"
        onClick={() => setDismissed(true)}
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
