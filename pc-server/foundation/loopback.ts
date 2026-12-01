// foundation/loopback.ts — Single source for loopback hostname checks (pure, zero-dependency)
// Shared by port-binding and origin-relay (bundled into web-ui, so must not reference Bun/node).

/** Loopback bind group; first entry is primary (used for OS port assignment and fallback). */
export const LOOPBACK_GROUP = ["127.0.0.1", "::1"] as const;

/** Three case-insensitive loopback spellings (including bracketed IPv6 in URLs). */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}
