// backup/file-refs.ts — Attachment reference scanning, rewriting, and content hashing.

import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import type { JsonValue } from "../foundation/types";

const PC_FILE_URL_RE = /\/api\/files\/(\d+)\/content/g;

// 5-7: chunked streaming hash (avoids >2GiB Buffer limit).
export function hashFileSha256(path: string): string | null {
  try {
    const fd = openSync(path, "r");
    try {
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
      let read: number;
      while ((read = readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
      return hash.digest("hex");
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Collect referenced file ids from arbitrary JSON text into the given set. */
export function collectPcFileRefs(jsonText: string, into: Set<number>): void {
  for (const m of jsonText.matchAll(PC_FILE_URL_RE)) into.add(Number(m[1]));
}

/** Rewrite Android upload/<name> URIs to PC /api/files/<id>/content URLs.
 *  fileSchemeOnly restricts rewriting to file:// strings (for settings). */
export function rewriteAndroidFileUrl(url: string, map: Map<string, number>, opts: { fileSchemeOnly?: boolean } = {}): string {
  if (opts.fileSchemeOnly && !url.startsWith("file://")) return url;
  const match = url.match(/(?:^|[/\\])upload[/\\]([^/\\?#]+)/);
  if (!match) return url;
  const pcId = map.get(match[1]);
  if (pcId === undefined) return url;
  return `/api/files/${pcId}/content`;
}

/** Deep-rewrite Android upload references in any JSON value. */
export function rewriteAndroidFileUrlsDeep(value: JsonValue, map: Map<string, number>, opts: { fileSchemeOnly?: boolean } = {}): JsonValue {
  if (typeof value === "string") return rewriteAndroidFileUrl(value, map, opts);
  if (Array.isArray(value)) return value.map((v) => rewriteAndroidFileUrlsDeep(v, map, opts));
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewriteAndroidFileUrlsDeep(v as JsonValue, map, opts);
    return out;
  }
  return value;
}

/** Deep-rewrite /api/files/<id>/content references in any JSON value; unmapped ids stay untouched. */
export function rewritePcFileUrlsDeep(value: JsonValue, idMap: Map<number, number>): JsonValue {
  if (typeof value === "string") {
    return value.replace(PC_FILE_URL_RE, (whole, idStr: string) => {
      const mapped = idMap.get(Number(idStr));
      return mapped === undefined ? whole : `/api/files/${mapped}/content`;
    });
  }
  if (Array.isArray(value)) return value.map((v) => rewritePcFileUrlsDeep(v, idMap));
  if (value && typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value)) out[k] = rewritePcFileUrlsDeep(v as JsonValue, idMap);
    return out;
  }
  return value;
}
