// api/net-context.ts — Per-request network context (loopback detection).
//
// server.ts marks requests inside serve fetch (the only place with server.requestIP), and handlers
// query on demand without changing routeApi/handler signatures. WeakSet keys on Request with zero leaks.
//
// Semantics match /api/app/shutdown loopback gate (R5-1): requests with proxy forwarding headers are never
// treated as local — local reverse proxies (nginx/caddy) rewrite remote address to 127.0.0.1, whereas
// the Tauri shell and local UI always connect directly to the Bun port.

const loopbackRequests = new WeakSet<Request>();

export function isLoopbackAddress(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

export function hasProxyForwardHeaders(request: Request): boolean {
  return request.headers.has("x-forwarded-for") || request.headers.has("x-real-ip") || request.headers.has("forwarded");
}

/** Mark in serve fetch: direct local request iff remote address is loopback with no proxy forwarding headers. */
export function markRequestNetworkContext(request: Request, remoteAddress: string): void {
  if (isLoopbackAddress(remoteAddress) && !hasProxyForwardHeaders(request)) {
    loopbackRequests.add(request);
  }
}

/** Whether this request came directly from localhost (Tauri shell / local browser). Gates local-only
 *  endpoints such as data/export/to-path that write to arbitrary host paths. */
export function isLoopbackRequest(request: Request): boolean {
  return loopbackRequests.has(request);
}
