// api/handlers/files.ts — File routes (files/upload, content, path, extraction, delete)
// Rule: pure move from server.ts routeApi().

import type { ExtractionStatusDto, UploadFilesResponseDto, UploadedFileDto } from "../../foundation/types";
import { existsSync, unlinkSync } from "node:fs";
import { safeDataFilePath } from "../../files";
import { extname, join } from "node:path";
import type { StoredFile } from "../../foundation/types";
import { filesDir } from "../../foundation/paths";
import { saveState, state } from "../../persistence/json-store";
import { extractedTextPath, isExtractableDocument } from "../../files/index";
import { ensureExtractedTextAsync, getExtractionStatus } from "../../files/extraction";
import { error, json, mime } from "../request";

export async function handleFileRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "files/upload" && request.method === "POST") {
    const form = await request.formData();
    const uploaded: UploadedFileDto[] = await Promise.all(
      form.getAll("files").filter((item): item is File => item instanceof File).map(async (file) => {
        const fileId = state.nextFileId++;
        const target = join(filesDir, `${fileId}${extname(file.name)}`);
        await Bun.write(target, file);
        const entry: StoredFile = { id: fileId, path: target, fileName: file.name, mime: file.type || "application/octet-stream", size: file.size };
        state.files.push(entry);
        // Topic 4: return as soon as bytes hit disk; full-text extraction runs in a background subprocess so
        // large PDFs do not block uploads. Frontend gets "pending" and polls files/:id/extraction for progress;
        // if extraction is unfinished on send, fallbackDocumentText handles it (3-4 mechanism, unchanged).
        const extractable = isExtractableDocument(entry);
        if (extractable) ensureExtractedTextAsync(entry);
        console.log(`[upload] ${entry.fileName} (${(file.size / 1024).toFixed(1)} KB) stored, extraction=${extractable ? "pending" : "none"}`);
        return {
          id: fileId,
          url: `/api/files/${fileId}/content`,
          fileName: entry.fileName,
          mime: entry.mime,
          size: entry.size,
          extraction: extractable ? "pending" as const : "none" as const,
        };
      }),
    );
    saveState();
    const response: UploadFilesResponseDto = { files: uploaded };
    return json(response);
  }
  const fileContent = path.match(/^files\/(\d+)\/content$/);
  if (fileContent) {
    const entry = state.files.find((item) => item.id === Number(fileContent[1]));
    if (!entry || !existsSync(entry.path)) return error("File not found", 404);
    // File IDs are integer primary keys assigned at upload time; content for a given id
    // never changes (upload is write-once). The `immutable` directive tells the browser
    // never to revalidate this URL, so switching back to a previously-viewed conversation
    // hits the in-memory cache instantly instead of round-tripping to localhost.
    // Without this, the browser used heuristic caching (effectively none for /api/...
    // paths) and the user saw every image re-load on every conversation switch — even
    // ones they'd viewed seconds earlier. The ETag is a belt-and-suspenders fallback for
    // browsers that disregard `immutable`.
    return new Response(Bun.file(entry.path), {
      headers: {
        "Content-Type": entry.mime,
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": `"${entry.id}"`,
      },
    });
  }
  // Topic 4: extraction status/progress query (polled by frontend attachment chip until terminal state).
  const fileExtraction = path.match(/^files\/(\d+)\/extraction$/);
  if (fileExtraction && request.method === "GET") {
    const entry = state.files.find((item) => item.id === Number(fileExtraction[1]));
    if (!entry) return error("File not found", 404);
    const status = getExtractionStatus(entry);
    const response: ExtractionStatusDto = { status: status.status, done: status.done, total: status.total };
    return json(response);
  }
  const fileByPath = path.match(/^files\/path\/(.+)$/);
  if (fileByPath) {
    const target = safeDataFilePath(fileByPath[1]);
    if (!target) return error("File not found", 404);
    // Same caching rationale as the by-id endpoint above. Path-based fetches typically
    // come from Android-imported messages whose URL references survived migration —
    // those resolved paths point to immutable on-disk files.
    return new Response(Bun.file(target), {
      headers: {
        "Content-Type": mime(target),
        "Cache-Control": "public, max-age=31536000, immutable",
        "ETag": `"path:${fileByPath[1]}"`,
      },
    });
  }
  const fileDelete = path.match(/^files\/(\d+)$/);
  if (fileDelete && request.method === "DELETE") {
    const deleteId = Number(fileDelete[1]);
    const target = state.files.find((item) => item.id === deleteId);
    state.files = state.files.filter((item) => item.id !== deleteId);
    // 5-7: previously only deleted the ledger entry, leaking physical bytes on disk.
    // Deduplicated legacy entries may share a path; delete bytes only when unreferenced, along with extraction sidecar.
    if (target?.path && !state.files.some((item) => item.path === target.path)) {
      try { unlinkSync(target.path); } catch { /* missing or locked, ignore */ }
    }
    try { unlinkSync(extractedTextPath(deleteId)); } catch { /* no sidecar */ }
    saveState();
    return json({ status: "deleted" });
  }
  return null;
}
