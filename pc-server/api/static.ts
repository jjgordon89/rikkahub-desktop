// api/static.ts — Embedded web-ui static file serving (SPA fallback and caching policy).
// Discipline: only handles static asset resolution and Cache-Control; API routes live in server.ts / api/handlers.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { executableDir, rootDir } from "../foundation/paths";
import { mime } from "./request";

// Batch 2 R7-1 (defense in depth): Tauri loads http://127.0.0.1 from this server, where
// tauri.conf.json CSP does not apply — HTML response headers here are the only effective CSP
// (and also cover web-hosted / reverse-proxy modes). script-src cannot be tightened because
// Vite index.html has inline scripts and workbench srcDoc preview iframes inherit parent CSP.
// Minimal zero-regression directive set:
//   object-src 'none'      — block <object>/<embed> injection
//   base-uri 'self'        — block <base href> relative URL hijacking
//   form-action 'self'     — block cross-origin form submission
//   frame-ancestors 'self' — prevent clickjacking in web-hosted mode
export const HTML_CSP = "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

// Exported separately so api/origin-relay.ts uses the exact same candidate dirs to load splash.html.
export function resolveStaticRoot(): string | null {
  const candidates = [
    resolve(executableDir, "web-ui", "build", "client"),
    resolve(executableDir, "web-ui", "build"),
    resolve(rootDir, "web-ui", "build", "client"),
    resolve(rootDir, "web-ui", "build"),
    resolve(rootDir, "web-ui", "dist"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "index.html"))) ?? null;
}

export async function routeStatic(url: URL, headInjection?: string) {
  const staticRoot = resolveStaticRoot();
  if (!staticRoot) {
    return new Response("web-ui is not built. Run `cd web-ui && bun install && bun run build`.", { status: 200 });
  }
  const requested = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const target = resolve(staticRoot, requested);
  // Batch 2 R1-3: prefix check must include path separator — bare startsWith(staticRoot)
  // would allow sibling dirs with the same prefix (e.g. /x/build/client2).
  if (target.startsWith(staticRoot + sep) && existsSync(target)) {
    const contentType = mime(target);
    if (headInjection && contentType.startsWith("text/html")) {
      return htmlWithHeadInjection(target, headInjection);
    }
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": staticCacheControl(url.pathname, target),
    };
    if (contentType.startsWith("text/html")) headers["Content-Security-Policy"] = HTML_CSP;
    return new Response(Bun.file(target), { headers });
  }
  // SPA fallback (index.html): never cache, so WebView2 always fetches the latest index.html
  // and its hashed css/js assets after an in-place upgrade.
  if (headInjection) {
    return htmlWithHeadInjection(join(staticRoot, "index.html"), headInjection);
  }
  return new Response(Bun.file(join(staticRoot, "index.html")), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

/** Used only on origin-relay landing: read HTML text, inject payload at start of <head>, return no-store.
 *  All other static responses stay streamed via Bun.file. Falls back to returning HTML unchanged if <head> is missing. */
function htmlWithHeadInjection(filePath: string, injection: string): Response {
  const html = readFileSync(filePath, "utf8");
  const body = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (headOpen) => headOpen + injection)
    : html;
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": HTML_CSP,
    },
  });
}

// Static asset Cache-Control policy (prevents stale WebView2 cache after upgrade):
//   index.html -> no-store (unhashed entry point)
//   /assets/*  -> immutable + 1 year (content-hashed by Vite)
//   others     -> 1 hour short cache fallback
function staticCacheControl(pathname: string, target: string): string {
  if (target.endsWith("index.html") || pathname === "/") return "no-store";
  if (pathname.startsWith("/assets/") && /\.(css|js|mjs|woff2?|ttf|otf|wasm)$/i.test(target)) {
    return "public, max-age=31536000, immutable";
  }
  return "public, max-age=3600";
}
