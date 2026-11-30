// components/settings/data/backup.tsx — Data › Backup & Restore: local backup/restore,
// last cloud restore report, WebDAV, and S3 (forms in webdav.tsx / s3.tsx, shared remote ops in remote.tsx).

import * as React from "react";
import { useTranslation } from "react-i18next";
import { Download, Loader2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import { Notice } from "~/components/ui/notice";
import api, { appendWebAuthQuery } from "~/services/api";
import { isTauriEnvironment } from "~/lib/system-info";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { useSettingsStore } from "~/stores/app-store";
import { patchBackupTask, useBackupTaskStore } from "~/stores/backup-task-store";
import { confirmDialog } from "~/stores/confirm-store";
import type { Settings } from "~/types";
import { SettingsGroup, SettingsStack } from "~/components/settings/shared";
import {
  ANDROID_COMPAT_CARD_ENABLED,
  AndroidCompatCard,
  fetchSchemaStatus,
  useSchemaStatus,
} from "~/components/settings/data/android-compat";
import { BackupProgress } from "~/components/settings/data/progress";
import { S3BackupCard } from "~/components/settings/data/s3";
import { WebDavBackupCard } from "~/components/settings/data/webdav";
import { AssistantRecoveryCard } from "~/components/settings/data/assistant-recovery";

export function BackupSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  const importInputRef = React.useRef<HTMLInputElement>(null);
  // Long-running task state lives in backup-task-store so progress persists across tab switches.
  const { exporting, importing, importPhase, importProgress, exportLoaded: exportedBytes, exportTotal: exportTotalBytes } =
    useBackupTaskStore();
  const exportProgress = exportTotalBytes > 0 ? Math.round((exportedBytes / exportTotalBytes) * 100) : 0;
  const [schemaStatus, setSchemaStatus] = useSchemaStatus();
  // Badge warning that remote backups exclude conversations: shown only when Android compat is enabled and confirmed unregistered.
  const chatUnsyncable = ANDROID_COMPAT_CARD_ENABLED && schemaStatus != null && !schemaStatus.hasAndroidSchema;

  // Use global confirmDialog (mounted at root above settings modal) instead of a fixed overlay
  // inside DialogContent, which traps fixed positioning due to transform + overflow-hidden.
  const handleExportClick = async () => {
    // Use the freshly fetched count for the dialog description since setSchemaStatus is async.
    let status = schemaStatus;
    try {
      const fresh = await fetchSchemaStatus();
      if (fresh) {
        status = fresh;
        setSchemaStatus(fresh);
      }
    } catch {
      // Don't block export if status query fails; fall back to last known count (or 0).
    }
    const withSchema = !ANDROID_COMPAT_CARD_ENABLED || status?.hasAndroidSchema === true;
    const confirmed = await confirmDialog({
      title: t("settings:data.export_confirm_title"),
      description: withSchema
        ? t("settings:data.export_with_schema", { count: status?.conversationCount ?? 0 })
        : t("settings:data.export_without_schema"),
      confirmLabel: withSchema ? t("settings:data.confirm_export") : t("settings:data.export_no_chat"),
    });
    if (confirmed) await doExport();
  };

  // Desktop (Tauri) export prompts for a save path before generating so canceling leaves no files.
  // Server writes the zip directly to disk (zero HTTP transfer / no byte progress).
  const doExportToPickedPath = async () => {
    let target: string | null = null;
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      // Suggested filename matches the server GET flow.
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/T/, "_").replace(/Z$/, "").replace(/-/g, "").slice(0, 15);
      target = await save({
        defaultPath: `rikkahub-backup-${stamp}.zip`,
        filters: [{ name: "Zip", extensions: ["zip"] }],
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings:data.export_failed"));
      return;
    }
    if (!target) return; // User canceled
    patchBackupTask({ exporting: true });
    const prepToast = toast.loading(t("settings:data.export_preparing"));
    try {
      const res = await fetch(appendWebAuthQuery("/api/data/export/to-path"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetPath: target }),
      });
      const data = (await res.json().catch(() => null)) as
        | { ok?: boolean; fileName?: string; warnings?: string[]; error?: string }
        | null;
      if (!res.ok || !data?.ok) {
        throw new Error(data?.error || t("settings:data.export_http_error", { status: res.status }));
      }
      toast.dismiss(prepToast);
      // Show the full chosen path in the success message.
      toast.success(t("settings:data.export_done", { name: target }), { duration: 8000 });
      for (const warning of data.warnings ?? []) toast.warning(warning, { duration: 12000 });
    } catch (err) {
      toast.dismiss(prepToast);
      toast.error(err instanceof Error ? err.message : t("settings:data.export_failed"));
    } finally {
      patchBackupTask({ exporting: false });
    }
  };

  const doExport = async () => {
    if (isTauriEnvironment()) {
      await doExportToPickedPath();
      return;
    }
    patchBackupTask({ exporting: true, exportLoaded: 0, exportTotal: 0 });
    const prepToast = toast.loading(t("settings:data.export_preparing"));
    try {
      // Download the zip via XHR so we can read onprogress (loaded / total) and surface a
      // progress bar — Bun's response carries a Content-Length so the browser knows the
      // total up front. ky/fetch don't expose download progress without a custom
      // ReadableStream consumer; XHR is simpler and well-supported by Tauri's webview.
      const result: { blob: Blob; fileName: string; warnings: string[] } = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", appendWebAuthQuery("/api/data/export"));
        xhr.responseType = "blob";
        xhr.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            patchBackupTask({ exportTotal: ev.total, exportLoaded: ev.loaded });
          } else {
            // Server didn't send Content-Length (shouldn't happen with our endpoint, but be
            // defensive). At least bump the byte counter so the user sees something moving.
            patchBackupTask({ exportLoaded: ev.loaded });
          }
        };
        xhr.onerror = () => reject(new Error(t("settings:data.export_network_error")));
        xhr.onabort = () => reject(new Error(t("settings:data.export_cancelled")));
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            // X-Export-Filename is set by the server with the canonical zip filename, so we
            // don't have to recompute the timestamp on the client (and risk it drifting).
            const headerName = xhr.getResponseHeader("X-Export-Filename") || "";
            // B4-1: Parse degradation warnings (Android DB failure / missing attachments) from response headers.
            let warnings: string[] = [];
            const warningsHeader = xhr.getResponseHeader("X-Export-Warnings");
            if (warningsHeader) {
              try {
                const parsed = JSON.parse(warningsHeader);
                if (Array.isArray(parsed)) warnings = parsed.map((w) => String(w));
              } catch {
                warnings = [];
              }
            }
            const fallback = `rikkahub-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`;
            resolve({ blob: xhr.response as Blob, fileName: headerName || fallback, warnings });
          } else {
            reject(new Error(t("settings:data.export_http_error", { status: xhr.status })));
          }
        };
        xhr.send();
      });

      // Hand off the blob to a hidden <a download> click; the browser writes it to its
      // default Downloads folder. We can't get the real filesystem path back from the
      // browser API, but we tell the user the filename and where to look.
      const url = URL.createObjectURL(result.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = result.fileName;
      document.body.append(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);

      toast.dismiss(prepToast);
      // Long-lived success toast so the user has time to read the filename before it dismisses.
      // 8s is enough to copy the name into a file manager search box if they want.
      toast.success(t("settings:data.export_done", { name: result.fileName }), { duration: 8000 });
      // B4-1: Show an explicit warning when backup succeeded with missing items.
      for (const warning of result.warnings) {
        toast.warning(warning, { duration: 12000 });
      }
    } catch (error) {
      toast.dismiss(prepToast);
      toast.error(error instanceof Error ? error.message : t("settings:data.export_failed"));
    } finally {
      patchBackupTask({ exporting: false, exportLoaded: 0, exportTotal: 0 });
    }
  };

  const importData = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!(await confirmDialog({ title: t("settings:data.import_confirm"), danger: true }))) return;

    patchBackupTask({ importing: true, importPhase: "uploading", importProgress: 0 });
    try {
      // Stream the file body directly to /api/data/import as application/octet-stream rather
      // than wrap it in multipart/form-data. Two reasons:
      //   1. Users have reported 10+ GB backups. `Buffer.from(await file.arrayBuffer())` on
      //      the server doubles JS heap memory; with streaming, the server writes chunks
      //      straight to disk and never holds the full body in memory.
      //   2. fetch() can't report upload progress. XMLHttpRequest can. We need the progress
      //      bar so the user doesn't think the app froze during a multi-GB upload.
      // The backend's data/import endpoint detects octet-stream via Content-Type and routes
      // to the streaming path; multipart still works as a fallback.
      const result = await new Promise<{
        status: string;
        source?: string;
        summary?: string[];
        warnings?: string[];
        settings: Settings;
      }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        // Auth token goes via the query-string helper since XHR doesn't run through the
        // ky beforeRequest hook that would otherwise inject the Authorization header.
        xhr.open("POST", appendWebAuthQuery("/api/data/import"));
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        // X-Filename lets the server log the original name (useful for triage); the magic
        // bytes still determine format. Filename is URI-encoded so non-ASCII names survive.
        xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            patchBackupTask({ importProgress: pct });
          }
        };
        xhr.upload.onload = () => {
          // Upload finished, but server is still processing — switch phase so the UI shows
          // the indeterminate "processing" hint instead of stuck-at-100% progress bar.
          patchBackupTask({ importPhase: "processing" });
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText));
            } catch (err) {
              reject(new Error("Invalid server response"));
            }
          } else {
            // Try to surface the server-side error message rather than the raw status code.
            let serverError = `HTTP ${xhr.status}`;
            try {
              const parsed = JSON.parse(xhr.responseText) as { error?: string };
              if (parsed.error) serverError = parsed.error;
            } catch {
              /* keep status code */
            }
            reject(new Error(serverError));
          }
        };
        xhr.onerror = () => reject(new Error(t("settings:data.import_network_error")));
        xhr.onabort = () => reject(new Error(t("settings:data.import_cancelled")));
        // No timeout — large backups may take 10+ minutes through upload + extract + SQLite.
        xhr.timeout = 0;
        xhr.send(file);
      });
      useSettingsStore.getState().setSettings(result.settings);
      if (result.source === "android-zip") {
        const lines = (result.summary ?? []).filter(Boolean);
        toast.success(
          lines.length
            ? t("settings:data.import_android_lines", { lines: lines.join("; ") })
            : t("settings:data.import_android"),
        );
      } else {
        toast.success(t("settings:data.import_done"));
      }
      // Security warning (e.g. imported custom_js): longer toast duration so user sees it
      for (const warning of result.warnings ?? []) {
        toast.warning(warning, { duration: 15000 });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:data.import_failed"));
    } finally {
      patchBackupTask({ importing: false, importPhase: "idle", importProgress: 0 });
    }
  };

  return (
    <>
      {ANDROID_COMPAT_CARD_ENABLED ? (
        <AndroidCompatCard schemaStatus={schemaStatus} onSchemaStatus={setSchemaStatus} />
      ) : null}
      <SettingsStack>
      <SettingsGroup
        title={t("settings:data.backup_title")}
        description={t("settings:data.backup_desc")}
      >
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            variant="tertiary"
            size="compact"
            onClick={() => void handleExportClick()}
            disabled={exporting || importing}
          >
            {exporting ? <Loader2 className="animate-spin" /> : <Download />}
            {t("settings:data.export_backup")}
          </Button>
          <Button
            variant="tertiary"
            size="compact"
            onClick={() => importInputRef.current?.click()}
            disabled={importing || exporting}
          >
            {importing ? <Loader2 className="animate-spin" /> : <Upload />}
            {t("settings:data.import_backup")}
          </Button>
          <input
            ref={importInputRef}
            className="sr-only"
            type="file"
            accept="application/json,.json,application/zip,.zip"
            onChange={(event) => void importData(event)}
          />
        </div>
        {exporting ? (
          <BackupProgress
            label={exportTotalBytes > 0 ? t("settings:data.downloading") : t("settings:data.preparing_file")}
            detail={
              exportTotalBytes > 0
                ? t("settings:data.progress_mb", {
                    loaded: (exportedBytes / (1024 * 1024)).toFixed(1),
                    total: (exportTotalBytes / (1024 * 1024)).toFixed(1),
                    percent: exportProgress,
                  })
                : undefined
            }
            percent={exportTotalBytes > 0 ? exportProgress : null}
            hint={exportTotalBytes === 0 ? t("settings:data.pack_slow") : undefined}
          />
        ) : null}
        {importing ? (
          <BackupProgress
            label={
              importPhase === "uploading"
                ? t("settings:data.uploading")
                : importPhase === "processing"
                  ? t("settings:data.extracting")
                  : t("settings:data.preparing")
            }
            detail={importPhase === "uploading" ? t("settings:data.progress_percent", { percent: importProgress }) : undefined}
            percent={importPhase === "uploading" ? importProgress : null}
            hint={importPhase === "processing" ? t("settings:data.extract_slow") : undefined}
          />
        ) : null}
      </SettingsGroup>
        <RestoreReport report={settings.lastRestoreReport} />
        <WebDavBackupCard config={settings.webDavConfig} chatUnsyncable={chatUnsyncable} />
        <S3BackupCard config={settings.s3Config} chatUnsyncable={chatUnsyncable} />
      </SettingsStack>
      {/* Recovery card self-gates on scan results; placed at bottom so healthy users never see it */}
      <AssistantRecoveryCard />
    </>
  );
}

/**
 * Degradation report from the last cloud restore. Shown only when items were skipped/degraded
 * (attachment deduplication alone does not trigger it). Dismissing clears it on the backend.
 */
function RestoreReport({ report }: { report: Settings["lastRestoreReport"] }) {
  const { t } = useTranslation();
  const [dismissing, setDismissing] = React.useState(false);
  if (!report || (!report.dbReadError && report.messageNodesUnreadable === 0)) return null;
  const dismiss = async () => {
    setDismissing(true);
    try {
      await api.delete("data/restore-report");
      patchSettingsLocal({ lastRestoreReport: null });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("settings:common.save_failed"));
    } finally {
      setDismissing(false);
    }
  };
  return (
    <Notice
      tone="warning"
      action={
        <Button size="compact" variant="tertiary" disabled={dismissing} onClick={() => void dismiss()}>
          {t("settings:data.restore_report_dismiss")}
        </Button>
      }
    >
      <div className="font-medium">
        {t("settings:data.restore_report_title")} · {new Date(report.finishedAt).toLocaleString()}
      </div>
      <ul className="mt-1.5 list-inside list-disc space-y-0.5">
        {report.dbReadError ? (
          <li>{t("settings:data.restore_report_db_error", { error: report.dbReadError })}</li>
        ) : null}
        {report.messageNodesUnreadable > 0 ? (
          <li>{t("settings:data.restore_report_nodes_skipped", { count: report.messageNodesUnreadable })}</li>
        ) : null}
        {report.filesDeduped > 0 ? (
          <li className="text-[var(--ds-text-secondary)]">
            {t("settings:data.restore_report_files_deduped", { count: report.filesDeduped })}
          </li>
        ) : null}
      </ul>
    </Notice>
  );
}
