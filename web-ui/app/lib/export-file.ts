// File export orchestrator: desktop writes to dataDir/exports/ via backend with a
// reveal-in-folder toast action; browser uses standard file download.

import { toast } from "sonner";

import i18n from "~/i18n";
import { isDesktopShell } from "~/lib/external-link";
import { revealExportFile, saveExportFile } from "~/services/api";

function t(key: string, params?: Record<string, unknown>): string {
  return i18n.t(`message:chat_message.${key}`, params ?? {});
}

export interface ExportFileResult {
  /** Actual saved filename on desktop (may include collision suffix); requested filename in browser. */
  filename: string;
  /** Absolute file path on desktop; null in browser. */
  path: string | null;
}

function toastSuccess(filename: string, path: string | null): void {
  toast.success(t("export_success"), {
    description: t("export_success_desc", { filename }),
    duration: 7000,
    ...(path
      ? {
          action: {
            label: t("export_show_in_folder"),
            onClick: () => void revealExportFile(path).catch(() => {}),
          },
        }
      : {}),
  });
}

function fallbackDownload(content: string | Blob, filename: string): void {
  const blob = typeof content === "string" ? new Blob([content]) : content;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Export text (Markdown): save + reveal on desktop, download in browser. */
export async function exportTextFile(content: string, filename: string): Promise<ExportFileResult> {
  if (isDesktopShell()) {
    const saved = await saveExportFile(filename, content);
    toastSuccess(saved.filename, saved.path);
    return saved;
  }
  fallbackDownload(content, filename);
  toastSuccess(filename, null);
  return { filename, path: null };
}

/** Export dataURL (PNG screenshot): save + reveal on desktop, download in browser. */
export async function exportDataUrlFile(dataUrl: string, filename: string): Promise<ExportFileResult> {
  if (isDesktopShell()) {
    // Send base64 payload directly to backend for decoding/saving without Blob conversion.
    const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
    const saved = await saveExportFile(filename, base64, "base64");
    toastSuccess(saved.filename, saved.path);
    return saved;
  }
  fallbackDownload(dataUrlToBlob(dataUrl), filename);
  toastSuccess(filename, null);
  return { filename, path: null };
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [header, base64] = dataUrl.split(",");
  const mime = header.match(/data:(.*?)(;|$)/)?.[1] ?? "application/octet-stream";
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  return new Blob([bytes], { type: mime });
}
