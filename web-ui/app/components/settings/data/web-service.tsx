// components/settings/data/web-service.tsx — Data > Web Service: access password.

import * as React from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import { StatusBadge } from "~/components/ui/status-badge";
import { clearWebAuthToken, fetchWebAuthStatus, requestWebAuthToken, setWebPassword, type WebAuthStatus } from "~/services/api";
import { patchSettingsLocal } from "~/lib/settings-patch";
import type { Settings } from "~/types";
import { PasswordInput, SettingsGroup, SettingsStack } from "~/components/settings/shared";

/** Data > Web Service: access password for exposed Docker / reverse-proxy deployments. */
export function WebServiceSection({ settings }: { settings: Settings; onSettings: (settings: Settings) => void }) {
  const { t } = useTranslation();
  // Access password status via /api/web-auth/status (boolean only, never returns hash).
  const [webAuthStatus, setWebAuthStatus] = React.useState<WebAuthStatus | null>(null);
  const [webPwCurrent, setWebPwCurrent] = React.useState("");
  const [webPwNew, setWebPwNew] = React.useState("");
  const [webPwBusy, setWebPwBusy] = React.useState(false);
  const refreshWebAuthStatus = React.useCallback(async () => {
    try {
      setWebAuthStatus(await fetchWebAuthStatus());
    } catch {
      // On probe failure, keep current state and fall back to settings.webServerJwtEnabled.
    }
  }, []);
  React.useEffect(() => {
    void refreshWebAuthStatus();
  }, [refreshWebAuthStatus]);
  const webAuthConfigured = webAuthStatus?.configured ?? settings.webServerJwtEnabled === true;
  const submitWebPassword = React.useCallback(
    async (clear: boolean) => {
      if (webPwBusy) return;
      setWebPwBusy(true);
      try {
        await setWebPassword({
          currentPassword: webAuthConfigured ? webPwCurrent : undefined,
          newPassword: clear ? "" : webPwNew,
        });
        // Exchange new password for a fresh token immediately so the next request does not 401; clear token when removing password.
        if (clear) clearWebAuthToken();
        else await requestWebAuthToken(webPwNew);
        setWebPwCurrent("");
        setWebPwNew("");
        await refreshWebAuthStatus();
        patchSettingsLocal({ webServerJwtEnabled: !clear });
        toast.success(t(clear ? "settings:data.web_password_cleared" : "settings:data.web_password_saved"));
      } catch (error) {
        toast.error((error as Error).message || t("settings:data.web_password_failed"));
      } finally {
        setWebPwBusy(false);
      }
    },
    [webPwBusy, webAuthConfigured, webPwCurrent, webPwNew, refreshWebAuthStatus, t],
  );

  return (
    <SettingsStack>
      <SettingsGroup
        title={t("settings:data.web_password_title")}
        description={t("settings:data.web_password_desc")}
        action={
          <StatusBadge tone={webAuthConfigured ? "success" : "neutral"}>
            {webAuthConfigured ? t("settings:data.enabled") : t("settings:data.disabled")}
          </StatusBadge>
        }
      >
        {/* Access password: read-only notice if locked by argv/env, otherwise set/change/clear inline */}
        {webAuthStatus?.lockedByDeployment ? (
          <Notice className="mt-3">{t("settings:data.web_password_locked")}</Notice>
        ) : (
          <div className="mt-3 max-w-md space-y-2">
            {webAuthConfigured ? (
              <PasswordInput
                value={webPwCurrent}
                onChange={setWebPwCurrent}
                placeholder={t("settings:data.web_password_current")}
                aria-label={t("settings:data.web_password_current")}
              />
            ) : null}
            <PasswordInput
              value={webPwNew}
              onChange={setWebPwNew}
              placeholder={
                webAuthConfigured
                  ? t("settings:data.web_password_new")
                  : t("settings:data.web_password_set")
              }
              aria-label={
                webAuthConfigured
                  ? t("settings:data.web_password_new")
                  : t("settings:data.web_password_set")
              }
            />
            <div className="flex items-center gap-2 pt-1">
              <Button
                size="compact"
                disabled={webPwBusy || (webAuthConfigured ? !webPwCurrent || !webPwNew : !webPwNew)}
                onClick={() => void submitWebPassword(false)}
              >
                {webAuthConfigured
                  ? t("settings:data.web_password_change")
                  : t("settings:data.web_password_set_action")}
              </Button>
              {webAuthConfigured ? (
                <Button
                  size="compact"
                  variant="danger"
                  disabled={webPwBusy || !webPwCurrent}
                  onClick={() => void submitWebPassword(true)}
                >
                  {t("settings:data.web_password_clear")}
                </Button>
              ) : null}
            </div>
          </div>
        )}
      </SettingsGroup>
    </SettingsStack>
  );
}
