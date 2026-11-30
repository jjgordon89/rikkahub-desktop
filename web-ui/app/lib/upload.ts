// Shared file upload logic: type detection, MIME normalization, upload, and appending to the current draft.
// Used by both chat-input and global-drop-zone; shares global `uploading` state to prevent concurrent uploads.
import { toast } from "sonner";

import i18n from "~/i18n";
import { normalizeImageForModelUpload } from "~/lib/image-normalize";
import { detectUploadFile } from "~/lib/upload-detect";
import api from "~/services/api";
import { useAppStore } from "~/stores";
import type { UIMessagePart, UploadFilesResponseDto } from "~/types";

// Only list formats with actual backend parsers (legacy Office .doc/.xls/.ppt and .xlsx are excluded).
export const DOCUMENT_UPLOAD_ACCEPT = [
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".yaml",
  ".yml",
  ".pdf",
  ".docx",
  ".pptx",
  ".epub",
  "application/epub+zip",
].join(",");

function toMessagePart(file: UploadFilesResponseDto["files"][number]): UIMessagePart {
  if (file.mime.startsWith("image/")) {
    return {
      type: "image",
      url: file.url,
      metadata: { fileId: file.id },
    };
  }

  if (file.mime.startsWith("video/")) {
    return {
      type: "video",
      url: file.url,
      metadata: { fileId: file.id },
    };
  }

  if (file.mime.startsWith("audio/")) {
    return {
      type: "audio",
      url: file.url,
      metadata: { fileId: file.id },
    };
  }

  return {
    type: "document",
    url: file.url,
    fileName: file.fileName,
    mime: file.mime,
    metadata: { fileId: file.id },
  };
}

export function hasFilesInDataTransfer(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.files.length > 0) return true;
  return Array.from(dataTransfer.items).some((item) => item.kind === "file");
}

/**
 * Upload files to the server and pass returned attachment parts to onAddParts.
 * Tracks busy state in the global store (`uploading`) so all entry points stay mutually exclusive.
 *
 * @returns `{ error }` on failure (non-fatal skipped files are toasted internally).
 */
export async function uploadFilesToDraft(
  files: FileList | globalThis.File[] | null,
  onAddParts: (parts: UIMessagePart[]) => void,
): Promise<{ error: string | null }> {
  if (!files || files.length === 0) return { error: null };

  const allFiles = Array.from(files);
  // Concurrency guard: prevent overlapping uploads from any entry point.
  const { uploading: alreadyUploading, setUploading } = useAppStore.getState();
  if (alreadyUploading) return { error: null };
  // Set the busy state up front so the user gets immediate feedback even during the
  // (potentially slow) detection + image-normalization phases. Previously these ran
  // before setUploading(true) and outside the try/catch, so any throw in file-type
  // detection or image decoding silently rejected the whole upload with no UI feedback
  // — preventing silent no-op uploads.
  setUploading(true);
  try {
    const results = await Promise.all(
      allFiles.map(async (f) => {
        try {
          return { file: f, ...(await detectUploadFile(f)) };
        } catch {
          // Detection failed (corrupt buffer, file-type lib error) — fall back to
          // treating it as an allowed plain-text-ish upload rather than dropping it.
          return { file: f, allowed: true, mimeType: f.type || "application/octet-stream" };
        }
      }),
    );
    const uploadableFiles = results.filter((r) => r.allowed);
    const skippedFiles = results.filter((r) => !r.allowed);

    if (skippedFiles.length > 0) {
      toast.warning(i18n.t("input:chat.unsupported_file_skipped", { count: skippedFiles.length }));
    }

    if (uploadableFiles.length === 0) {
      return { error: null };
    }

    const formData = new FormData();
    const safeFiles = await Promise.all(
      uploadableFiles.map(async ({ file, mimeType }) => {
        // Override browser file.type with magic-byte detection to fix cross-platform MIME ambiguity
        const safeFile =
          file.type !== mimeType
            ? new globalThis.File([file], file.name, { type: mimeType })
            : file;
        // Image normalization can throw on corrupt/unsupported images — never let that
        // abort the whole upload; fall back to the original file.
        try {
          return await normalizeImageForModelUpload(safeFile);
        } catch {
          return safeFile;
        }
      }),
    );
    safeFiles.forEach((safeFile) => {
      formData.append("files", safeFile, safeFile.name);
    });

    // Upload via XHR for progress events (timeout=0); progress percentage drives the upload chip ring.
    // Server returns once bytes are persisted; text extraction runs in background and is polled by ExtractionBadge.
    useAppStore.getState().setUploadProgress(0);
    const response = await api.postMultipartWithProgress<UploadFilesResponseDto>(
      "files/upload",
      formData,
      (percent) => useAppStore.getState().setUploadProgress(percent),
    );
    const parts = response.files.map(toMessagePart);
    onAddParts(parts);
    return { error: null };
  } catch (uploadError) {
    const message =
      uploadError instanceof Error ? uploadError.message : i18n.t("input:chat.upload_failed");
    return { error: message };
  } finally {
    setUploading(false);
    useAppStore.getState().setUploadProgress(null);
  }
}
