// api/request.ts — HTTP request/response helpers (json/error/readJson/mime)
// Discipline: pure helpers with no business state.

import type { JsonValue } from "../foundation/types";

export function json(data: JsonValue | object, init: ResponseInit = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

/** errorCode: business error code for frontend i18n lookup (message is fallback). */
export function error(message: string, status = 400, errorCode?: string) {
  return json({ error: message, code: status, ...(errorCode ? { errorCode } : {}) }, { status });
}

/** 4-6: Throw on non-empty unparseable JSON body (mapped to 400 by routeApi) instead of silently returning {}. */
export class JsonBodyError extends Error {}

export async function readJson<T>(request: Request): Promise<T> {
  if (request.headers.get("content-length") === "0") return {} as T;
  const text = await request.text();
  if (text.trim() === "") return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new JsonBodyError("Malformed JSON body");
  }
}

export function mime(path: string) {
  if (path.endsWith(".html")) return "text/html; charset=utf-8";
  if (path.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (path.endsWith(".css")) return "text/css; charset=utf-8";
  if (path.endsWith(".svg")) return "image/svg+xml";
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".webp")) return "image/webp";
  if (path.endsWith(".ico")) return "image/x-icon";
  // R1-8: Explicit MIME types for custom fonts (ttf/otf/woff/woff2) and .wasm.
  if (path.endsWith(".woff2")) return "font/woff2";
  if (path.endsWith(".woff")) return "font/woff";
  if (path.endsWith(".ttf")) return "font/ttf";
  if (path.endsWith(".otf")) return "font/otf";
  if (path.endsWith(".json")) return "application/json; charset=utf-8";
  if (path.endsWith(".wasm")) return "application/wasm";
  return "application/octet-stream";
}

/** R5-2: Standard SSE response headers. X-Accel-Buffering: no disables reverse-proxy buffering
 *  (e.g. nginx) so streaming events flush immediately. Shared by all text/event-stream endpoints. */
export function sseHeaders(overrides?: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...overrides,
  };
}
