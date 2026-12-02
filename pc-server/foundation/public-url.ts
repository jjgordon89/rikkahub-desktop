// foundation/public-url.ts — Guard for model-controlled and custom-JS fetches.
// Rejects loopback, private, link-local, and metadata targets before the process connects.

import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const BLOCKED = new BlockList();
BLOCKED.addSubnet("0.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("10.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("100.64.0.0", 10, "ipv4");
BLOCKED.addSubnet("127.0.0.0", 8, "ipv4");
BLOCKED.addSubnet("169.254.0.0", 16, "ipv4");
BLOCKED.addSubnet("172.16.0.0", 12, "ipv4");
BLOCKED.addSubnet("192.0.0.0", 24, "ipv4");
BLOCKED.addSubnet("192.0.2.0", 24, "ipv4");
BLOCKED.addSubnet("192.168.0.0", 16, "ipv4");
BLOCKED.addSubnet("198.18.0.0", 15, "ipv4");
BLOCKED.addSubnet("198.51.100.0", 24, "ipv4");
BLOCKED.addSubnet("203.0.113.0", 24, "ipv4");
BLOCKED.addSubnet("224.0.0.0", 4, "ipv4");
BLOCKED.addSubnet("240.0.0.0", 4, "ipv4");
BLOCKED.addAddress("::", "ipv6");
BLOCKED.addAddress("::1", "ipv6");
BLOCKED.addSubnet("fc00::", 7, "ipv6");
BLOCKED.addSubnet("fe80::", 10, "ipv6");
BLOCKED.addSubnet("ff00::", 8, "ipv6");
BLOCKED.addSubnet("2001:db8::", 32, "ipv6");

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.google",
]);

/** True for addresses that must not be fetched on behalf of a model or untrusted script. */
export function isBlockedIpAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1]) return isBlockedIpAddress(mapped[1]);
  const kind = isIP(normalized);
  if (kind === 4) return BLOCKED.check(normalized, "ipv4");
  if (kind === 6) return BLOCKED.check(normalized, "ipv6");
  return true;
}

function blockedHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host || BLOCKED_HOSTS.has(host)) return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return true;
  return false;
}

/**
 * Accept an http(s) URL whose host is a public address.
 * IP literals are checked directly. Names are resolved and refused when any record is non-public.
 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("URL is not valid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs can be fetched");
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials cannot be fetched");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (blockedHostname(host)) {
    throw new Error("Refusing to fetch a local or internal host");
  }
  if (isIP(host)) {
    if (isBlockedIpAddress(host)) throw new Error("Refusing to fetch a non-public address");
    return url;
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`Could not resolve ${host}`);
  }
  if (records.length === 0) throw new Error(`Could not resolve ${host}`);
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error(`Refusing to fetch ${host} because it resolves to a non-public address`);
    }
  }
  return url;
}
