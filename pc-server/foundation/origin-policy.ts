// foundation/origin-policy.ts — CSRF origin allowlist for /api.
// A loopback bind trusts only loopback and Tauri origins. Host/Origin equality is
// reserved for exposed binds, where the UI is served from that same host.

import { isLoopbackHostname } from "./loopback";

export function isAllowedApiOrigin(originHeader: string | null, requestHost: string | null, loopbackOnly: boolean): boolean {
  if (!originHeader) return true;
  if (originHeader === "null") return false;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol === "tauri:") return true;
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHostname(host) || host === "tauri.localhost") return true;
  if (loopbackOnly) return false;
  return Boolean(requestHost && parsed.host.toLowerCase() === requestHost.trim().toLowerCase());
}
