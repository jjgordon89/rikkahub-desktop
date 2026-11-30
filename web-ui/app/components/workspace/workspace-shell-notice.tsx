import * as React from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw, SquareTerminal } from "lucide-react";
import { toast } from "sonner";

import { SettingsLink } from "~/components/settings/settings-link";
import { Button } from "~/components/ui/button";
import { extractErrorMessage } from "~/lib/error";
import { openExternal } from "~/lib/external-link";
import api from "~/services/api";

// Workspace shell notice: shown on empty state when bash detection fails (renders nothing when bash is available).
//
// With bundled bash fallback, this only appears briefly if no system bash exists and bundled bash is initializing.

const GIT_FOR_WINDOWS_URL = "https://git-scm.com/download/win";

interface ShellStatus {
  available: boolean;
  error: string | null;
  mountedTools: string[];
}

/** Module-level cache mirroring the server shell probe to avoid repeated requests. */
let cachedStatus: ShellStatus | null = null;

export function WorkspaceShellNotice() {
  const { t } = useTranslation("page");
  const [status, setStatus] = React.useState<ShellStatus | null>(cachedStatus);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (cachedStatus) return;
    let cancelled = false;
    api
      .get<{ shell: ShellStatus }>("workspaces/shell-status")
      .then((res) => {
        cachedStatus = res.shell;
        if (!cancelled) setStatus(res.shell);
      })
      .catch(() => {
        /* Ignore transient offline/restart errors */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!status || status.available) return null;

  const recheck = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api.post<{ shell: ShellStatus }>("workspaces/shell-status/refresh");
      cachedStatus = res.shell;
      setStatus(res.shell);
      if (res.shell.available) {
        toast.success(t("workspace.shell.recheck_ok"));
      } else {
        toast.error(t("workspace.shell.recheck_fail"));
      }
    } catch (err) {
      toast.error(extractErrorMessage(err, t("workspace.shell.recheck_fail")));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto mb-4 max-w-md rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-left">
      <div className="flex items-center gap-2 font-medium text-warning text-xs">
        <SquareTerminal className="size-3.5 shrink-0" strokeWidth={2} />
        {t("workspace.shell.title")}
      </div>
      <p className="mt-1.5 text-muted-foreground text-xs leading-relaxed">{t("workspace.shell.desc")}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 rounded-full px-3 text-xs"
          asChild
        >
          <SettingsLink search="?section=general&sub=app">{t("workspace.shell.set_path")}</SettingsLink>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 rounded-full px-3 text-muted-foreground text-xs"
          onClick={() => void openExternal(GIT_FOR_WINDOWS_URL)}
        >
          {t("workspace.shell.install")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 rounded-full px-3 text-muted-foreground text-xs"
          disabled={busy}
          onClick={() => void recheck()}
        >
          <RefreshCw className={`mr-1.5 size-3 ${busy ? "animate-spin" : ""}`} />
          {t("workspace.shell.recheck")}
        </Button>
      </div>
    </div>
  );
}
