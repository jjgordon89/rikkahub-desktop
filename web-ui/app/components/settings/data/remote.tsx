// components/settings/data/remote.tsx — Shared remote backup UI (WebDAV / S3): actions, progress, and file list.
// Provider differences live in REMOTE_BACKUP_KINDS; long-running task state persists in backup-task-store.

import { useTranslation } from "react-i18next";
import { Check, Download, Loader2, RefreshCw, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import i18n from "~/i18n";
import api, { appendWebAuthQuery } from "~/services/api";
import { useSettingsStore } from "~/stores/app-store";
import { patchRemoteTask, useBackupTaskStore, type RemoteBackupItem, type RemoteKind } from "~/stores/backup-task-store";
import { confirmDialog } from "~/stores/confirm-store";
import type { Settings } from "~/types";
import { SettingsEmpty, SettingsRow, SettingsRows } from "~/components/settings/shared";
import { BackupProgress } from "~/components/settings/data/progress";
import { warnIfNoSchema } from "~/components/settings/data/android-compat";

/** Endpoint prefix and i18n keys for a remote backup kind (`data/<prefix>/{list,test,delete}`, `/api/data/<prefix>/{backup,restore}/stream`). */
interface RemoteBackupKindSpec {
  prefix: string;
  keys: {
    empty: string;
    listFailed: string;
    connOk: string;
    connFailed: string;
    backupDone: string;
    backupFailed: string;
    restoreConfirm: string;
    restored: string;
    restoreFailed: string;
    deleted: string;
    deleteFailed: string;
  };
}

const REMOTE_BACKUP_KINDS: Record<RemoteKind, RemoteBackupKindSpec> = {
  webdav: {
    prefix: "webdav",
    keys: {
      empty: "settings:data.no_remote_backups",
      listFailed: "settings:data.webdav_list_failed",
      connOk: "settings:data.webdav_conn_ok",
      connFailed: "settings:data.webdav_conn_failed",
      backupDone: "settings:data.webdav_backup_done",
      backupFailed: "settings:data.webdav_backup_failed",
      restoreConfirm: "settings:data.restore_confirm",
      restored: "settings:data.webdav_restored",
      restoreFailed: "settings:data.webdav_restore_failed",
      deleted: "settings:data.webdav_deleted",
      deleteFailed: "settings:data.webdav_delete_failed",
    },
  },
  s3: {
    prefix: "s3",
    keys: {
      empty: "settings:data.no_remote_backups_s3",
      listFailed: "settings:data.s3_list_failed",
      connOk: "settings:data.s3_conn_ok",
      connFailed: "settings:data.s3_conn_failed",
      backupDone: "settings:data.s3_backup_done",
      backupFailed: "settings:data.s3_backup_failed",
      restoreConfirm: "settings:data.s3_restore_confirm",
      restored: "settings:data.s3_restored",
      restoreFailed: "settings:data.s3_restore_failed",
      deleted: "settings:data.s3_deleted",
      deleteFailed: "settings:data.s3_delete_failed",
    },
  },
};

/** Read backup SSE stream (progress / done / error) and resolve with the done payload. */
export async function consumeBackupSse(
  url: string,
  onProgress: (message: string, percent: number) => void,
  body?: string,
): Promise<Record<string, unknown>> {
  const response = await fetch(appendWebAuthQuery(url), {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: body ?? undefined,
  });
  if (!response.ok || !response.body) {
    const text = await response.text();
    throw new Error(text || `HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\n\n+/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      const eventName =
        block
          .split(/\r?\n/)
          .find((line) => line.startsWith("event:"))
          ?.slice(6)
          .trim() ?? "message";
      const dataText = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!dataText) continue;
      const data = JSON.parse(dataText) as Record<string, unknown>;
      if (eventName === "progress") {
        onProgress(String(data.message ?? ""), Number(data.percent ?? 0));
      } else if (eventName === "done") {
        return data;
      } else if (eventName === "error") {
        throw new Error(String(data.error ?? i18n.t("settings:data.op_failed")));
      }
    }
  }
  throw new Error(i18n.t("settings:data.conn_closed"));
}

/**
 * Remote backup controls: test connection / refresh list / backup now + progress bar + remote list.
 * `ensureSaved` flushes dirty config before running; `config` is sent with test connection.
 */
export function RemoteBackupPanel({
  kind,
  config,
  ensureSaved,
  canConnect,
  canList,
}: {
  kind: RemoteKind;
  config: unknown;
  ensureSaved: () => Promise<void>;
  /** Whether required fields for test connection and backup are filled. */
  canConnect: boolean;
  /** Whether required fields for listing remote backups are filled. */
  canList: boolean;
}) {
  const { t } = useTranslation();
  const { prefix, keys } = REMOTE_BACKUP_KINDS[kind];
  const { busy, progress, items } = useBackupTaskStore((state) => state.remote[kind]);

  /** Run an operation under the busy lock, toasting on error and optionally tracking progress. */
  const run = async (busyKey: string, failedKey: string, action: () => Promise<void>, withProgress = false) => {
    patchRemoteTask(kind, {
      busy: busyKey,
      ...(withProgress ? { progress: { message: t("settings:data.preparing"), percent: 0 } } : {}),
    });
    try {
      await action();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t(failedKey));
    } finally {
      patchRemoteTask(kind, withProgress ? { busy: "", progress: null } : { busy: "" });
    }
  };
  const onProgress = (message: string, percent: number) => patchRemoteTask(kind, { progress: { message, percent } });

  const refreshList = () =>
    run("list", keys.listFailed, async () => {
      await ensureSaved();
      const result = await api.get<{ items: RemoteBackupItem[] }>(`data/${prefix}/list`, { timeout: false });
      patchRemoteTask(kind, { items: result.items });
    });

  const testConnection = () =>
    run("test", keys.connFailed, async () => {
      await ensureSaved();
      await api.post(`data/${prefix}/test`, { config }, { timeout: false });
      toast.success(t(keys.connOk));
    });

  const backup = async () => {
    await warnIfNoSchema();
    await run(
      "backup",
      keys.backupFailed,
      async () => {
        await ensureSaved();
        const data = await consumeBackupSse(`/api/data/${prefix}/backup/stream`, onProgress);
        if (Array.isArray(data.items)) patchRemoteTask(kind, { items: data.items as RemoteBackupItem[] });
        toast.success(t(keys.backupDone));
      },
      true,
    );
  };

  const restore = async (item: RemoteBackupItem) => {
    if (!(await confirmDialog({ title: t(keys.restoreConfirm, { name: item.displayName }), danger: true }))) return;
    await run(
      `restore:${item.displayName}`,
      keys.restoreFailed,
      async () => {
        const data = await consumeBackupSse(
          `/api/data/${prefix}/restore/stream`,
          onProgress,
          JSON.stringify({ fileName: item.displayName }),
        );
        if (data.settings) useSettingsStore.getState().setSettings(data.settings as Settings);
        toast.success(t(keys.restored));
      },
      true,
    );
  };

  const remove = async (item: RemoteBackupItem) => {
    if (!(await confirmDialog({ title: t("settings:data.delete_confirm", { name: item.displayName }), danger: true }))) return;
    await run(`delete:${item.displayName}`, keys.deleteFailed, async () => {
      const result = await api.post<{ items: RemoteBackupItem[] }>(
        `data/${prefix}/delete`,
        { fileName: item.displayName },
        { timeout: false },
      );
      patchRemoteTask(kind, { items: result.items });
      toast.success(t(keys.deleted));
    });
  };

  return (
    <>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button
          variant="tertiary"
          size="compact"
          onClick={() => void testConnection()}
          disabled={Boolean(busy) || !canConnect}
        >
          {busy === "test" ? <Loader2 className="animate-spin" /> : <Check />}
          {t("settings:data.test_conn")}
        </Button>
        <Button
          variant="tertiary"
          size="compact"
          onClick={() => void refreshList()}
          disabled={Boolean(busy) || !canList}
        >
          {busy === "list" ? <Loader2 className="animate-spin" /> : <RefreshCw />}
          {t("settings:data.refresh_backups")}
        </Button>
        <Button size="compact" onClick={() => void backup()} disabled={Boolean(busy) || !canConnect}>
          {busy === "backup" && !progress ? <Loader2 className="animate-spin" /> : <Upload />}
          {t("settings:data.backup_now")}
        </Button>
      </div>
      {(busy === "backup" || busy.startsWith("restore:")) && progress ? (
        <BackupProgress
          label={progress.message}
          detail={progress.percent > 0 ? t("settings:data.progress_percent", { percent: progress.percent }) : undefined}
          percent={progress.percent > 0 ? progress.percent : null}
        />
      ) : null}
      <RemoteBackupList
        items={items}
        busy={busy}
        emptyText={t(keys.empty)}
        onRestore={(item) => void restore(item)}
        onDelete={(item) => void remove(item)}
      />
    </>
  );
}

/** Shared remote backup file list for WebDAV / S3 with restore and delete actions. */
function RemoteBackupList({
  items,
  busy,
  emptyText,
  onRestore,
  onDelete,
}: {
  items: RemoteBackupItem[];
  busy: string;
  emptyText: string;
  onRestore: (item: RemoteBackupItem) => void;
  onDelete: (item: RemoteBackupItem) => void;
}) {
  const { t } = useTranslation();
  if (items.length === 0) {
    return (
      <SettingsEmpty className="mt-4">{emptyText}</SettingsEmpty>
    );
  }
  return (
    <SettingsRows className="mt-3">
      {items.map((item) => (
        <SettingsRow
          key={item.displayName}
          label={<span className="block truncate">{item.displayName}</span>}
          description={
            <span className="tabular-nums">
              {new Date(item.lastModified || 0).toLocaleString()} · {Math.round((item.size || 0) / 1024)} KB
            </span>
          }
          control={
            <>
              <Button
                type="button"
                size="compact"
                variant="tertiary"
                onClick={() => onRestore(item)}
                disabled={Boolean(busy)}
              >
                {busy === `restore:${item.displayName}` ? <Loader2 className="animate-spin" /> : <Download />}
                {t("settings:data.restore")}
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="text-[var(--ds-icon)] hover:text-[var(--ds-danger)]"
                onClick={() => onDelete(item)}
                disabled={Boolean(busy)}
                aria-label={t("settings:data.delete_backup")}
                title={t("settings:data.delete_backup")}
              >
                {busy === `delete:${item.displayName}` ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Trash2 className="size-4" />
                )}
              </Button>
            </>
          }
        />
      ))}
    </SettingsRows>
  );
}
