// search/ssrf.ts — Deny private/link-local/metadata targets for server-side scrape fetches.
// Pure helpers: callers must invoke before (and when following redirects, between) host fetches.
// Residual risk: DNS rebinding between resolve and connect; document for operators.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Hostnames that always resolve (or historically resolve) to cloud metadata / loopback. */
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "kubernetes.default",
  "kubernetes.default.svc",
]);

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
}

/** IPv4 private / loopback / link-local / CGNAT / metadata ranges. */
export function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local (+ AWS/GCP metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  return false;
}

/** Expand IPv6 for prefix checks (handles :: compression and dotted IPv4-mapped tails). */
function expandIpv6(ip: string): number[] | null {
  const bare = ip.split("%")[0]!;
  let v4Tail: number[] | null = null;
  let hexPart = bare;
  const dotted = bare.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (dotted) {
    v4Tail = dotted[2]!.split(".").map((p) => Number(p));
    if (v4Tail.length !== 4 || v4Tail.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    hexPart = `${dotted[1]}0:0`;
  }
  const halves = hexPart.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] => {
    if (!side) return [];
    return side.split(":").map((h) => {
      if (!/^[0-9a-fA-F]{1,4}$/.test(h)) return NaN;
      return parseInt(h, 16);
    });
  };
  let groups: number[];
  if (halves.length === 1) {
    groups = parseSide(halves[0]!);
    if (groups.length !== 8 || groups.some((n) => !Number.isFinite(n))) return null;
  } else {
    const left = parseSide(halves[0]!);
    const right = parseSide(halves[1]!);
    if (left.some((n) => !Number.isFinite(n)) || right.some((n) => !Number.isFinite(n))) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  }
  if (v4Tail) {
    groups[6] = (v4Tail[0]! << 8) | v4Tail[1]!;
    groups[7] = (v4Tail[2]! << 8) | v4Tail[3]!;
  }
  return groups;
}

export function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups) return false;
  // :: / ::1
  if (groups.every((g) => g === 0)) return true;
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
  // fc00::/7 unique local
  if ((groups[0]! & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((groups[0]! & 0xffc0) === 0xfe80) return true;
  // IPv4-mapped ::ffff:x.x.x.x
  if (
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 &&
    groups[4] === 0 && groups[5] === 0xffff
  ) {
    const a = (groups[6]! >> 8) & 0xff;
    const b = groups[6]! & 0xff;
    const c = (groups[7]! >> 8) & 0xff;
    const d = groups[7]! & 0xff;
    return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
  }
  return false;
}

export function isBlockedIpLiteral(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version === 6) return isBlockedIpv6(ip);
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (isBlockedIpLiteral(host)) return true;
  return false;
}

/** Synchronous hostname / literal checks (no DNS). */
export function assertPublicHttpUrlSync(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SsrfBlockedError("Only http(s) URLs are allowed");
  }
  if (url.username || url.password) {
    throw new SsrfBlockedError("URLs with embedded credentials are blocked");
  }
  const host = normalizeHostname(url.hostname);
  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(`Blocked host: ${host || "(empty)"}`);
  }
  return url;
}

/** Resolve hostname and reject if any address is private / link-local / metadata. */
export async function assertPublicHttpUrl(rawUrl: string): Promise<URL> {
  const url = assertPublicHttpUrlSync(rawUrl);
  const host = normalizeHostname(url.hostname);
  if (isIP(host)) return url; // literal already checked
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SsrfBlockedError(`Unable to resolve host: ${host}`);
  }
  if (!addresses.length) throw new SsrfBlockedError(`Unable to resolve host: ${host}`);
  for (const entry of addresses) {
    if (isBlockedIpLiteral(entry.address)) {
      throw new SsrfBlockedError(`Blocked resolved address for ${host}: ${entry.address}`);
    }
  }
  return url;
}
