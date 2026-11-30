// Pure upload file type detection (no UI/store deps).
// Prefers magic bytes, falling back to extension; binaries must prove identity,
// while unrecognized (no magic bytes) files are allowed as text.
import { fileTypeFromBuffer } from "file-type";

// Zip-container documents: magic bytes only prove zip; extension determines the specific format.
const ZIP_CONTAINER_MIME_BY_EXTENSION: Record<string, string> = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".epub": "application/epub+zip",
};

const DOCUMENT_MIME_BY_EXTENSION: Record<string, string> = {
  ".epub": "application/epub+zip",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

// Kept in sync with DOCUMENT_UPLOAD_ACCEPT—only allow document formats with backend parsers.
const ALLOWED_DOCUMENT_MIMES = new Set([
  "application/pdf",
  ...Object.values(ZIP_CONTAINER_MIME_BY_EXTENSION),
]);

function extensionOf(name: string) {
  const match = name.toLowerCase().match(/\.[^.]+$/);
  return match?.[0] ?? "";
}

export async function detectUploadFile(
  file: globalThis.File,
): Promise<{ allowed: boolean; mimeType: string }> {
  const extension = extensionOf(file.name);
  const buffer = await file.slice(0, 4100).arrayBuffer();
  const detected = await fileTypeFromBuffer(buffer);

  // Unrecognized magic bytes -> text file -> allow as text/plain (avoids OS MIME misdetection like .ts -> video/mp2t)
  if (!detected)
    return { allowed: true, mimeType: DOCUMENT_MIME_BY_EXTENSION[extension] ?? "text/plain" };

  // Detected as image / video / audio -> allow using magic-bytes MIME
  if (
    detected.mime.startsWith("image/") ||
    detected.mime.startsWith("video/") ||
    detected.mime.startsWith("audio/")
  ) {
    return { allowed: true, mimeType: detected.mime };
  }

  if (ALLOWED_DOCUMENT_MIMES.has(detected.mime)) {
    return { allowed: true, mimeType: detected.mime };
  }
  // docx/pptx/epub are zip containers; some generators push [Content_Types].xml past file-type's
  // 4100-byte sniff window, degrading detection to application/zip. Trust known container extensions
  // for zip-family files; the backend zip parser validates actual contents.
  if (detected.mime === "application/zip" && ZIP_CONTAINER_MIME_BY_EXTENSION[extension]) {
    return { allowed: true, mimeType: ZIP_CONTAINER_MIME_BY_EXTENSION[extension] };
  }

  // Other recognized binary formats (exe, zip, etc.) -> reject
  return { allowed: false, mimeType: detected.mime };
}
