import { appendWebAuthQuery } from "~/services/api";

/**
 * Convert file URL to a loadable form.
 * - data: / http(s) URLs are returned as-is
 * - /api/... URLs get the web-auth query appended
 * - Anything else is returned as-is. Server has no path-based file endpoint; Android
 *   file:///.../upload/<name> refs are rewritten to /api/files/<id>/content on the server (Topic 3 H-1).
 
 */
export function resolveFileUrl(url: string): string {
  if (url.startsWith("/api/")) {
    return appendWebAuthQuery(url);
  }
  if (url.startsWith("api/")) {
    return appendWebAuthQuery(`/${url}`);
  }
  return url;
}
