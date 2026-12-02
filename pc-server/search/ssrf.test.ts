import { describe, expect, test } from "bun:test";
import {
  assertPublicHttpUrl,
  assertPublicHttpUrlSync,
  isBlockedHostname,
  isBlockedIpLiteral,
  isBlockedIpv4,
  isBlockedIpv6,
  SsrfBlockedError,
} from "./ssrf";

describe("SSRF denylist — IP literals", () => {
  test("blocks loopback, RFC1918, link-local, CGNAT, and metadata", () => {
    for (const ip of [
      "127.0.0.1",
      "127.1.2.3",
      "10.0.0.1",
      "10.255.255.255",
      "172.16.0.1",
      "172.31.255.1",
      "192.168.1.1",
      "169.254.169.254",
      "169.254.1.1",
      "100.64.0.1",
      "0.0.0.0",
      "198.18.0.1",
    ]) {
      expect(isBlockedIpv4(ip)).toBe(true);
      expect(isBlockedIpLiteral(ip)).toBe(true);
    }
  });

  test("allows public IPv4", () => {
    for (const ip of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "11.0.0.1"]) {
      expect(isBlockedIpv4(ip)).toBe(false);
      expect(isBlockedIpLiteral(ip)).toBe(false);
    }
  });

  test("blocks IPv6 loopback, ULA, link-local, and IPv4-mapped private", () => {
    for (const ip of [
      "::1",
      "::",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "::ffff:192.168.0.1",
      "::ffff:169.254.169.254",
    ]) {
      expect(isBlockedIpv6(ip)).toBe(true);
      expect(isBlockedIpLiteral(ip)).toBe(true);
    }
  });

  test("allows public IPv6", () => {
    expect(isBlockedIpv6("2001:4860:4860::8888")).toBe(false);
    expect(isBlockedIpLiteral("2606:4700:4700::1111")).toBe(false);
  });
});

describe("SSRF denylist — hostnames", () => {
  test("blocks localhost, metadata, .local/.internal, and IP literals as hosts", () => {
    for (const host of [
      "localhost",
      "LOCALHOST",
      "foo.localhost",
      "metadata.google.internal",
      "metadata",
      "svc.local",
      "db.internal",
      "127.0.0.1",
      "[::1]",
      "169.254.169.254",
    ]) {
      expect(isBlockedHostname(host.replace(/^\[|\]$/g, "")) || isBlockedHostname(host)).toBe(true);
    }
    expect(isBlockedHostname("localhost")).toBe(true);
    expect(isBlockedHostname("metadata.google.internal")).toBe(true);
    expect(isBlockedHostname("printer.local")).toBe(true);
    expect(isBlockedHostname("api.internal")).toBe(true);
    expect(isBlockedHostname("127.0.0.1")).toBe(true);
    expect(isBlockedHostname("::1")).toBe(true);
  });

  test("allows ordinary public hostnames", () => {
    expect(isBlockedHostname("example.com")).toBe(false);
    expect(isBlockedHostname("docs.github.com")).toBe(false);
  });
});

describe("assertPublicHttpUrlSync", () => {
  test("rejects non-http(s), credentials, and blocked hosts", () => {
    expect(() => assertPublicHttpUrlSync("ftp://example.com")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://user:pass@example.com/")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://127.0.0.1/")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://localhost/")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://[::1]/")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://169.254.169.254/latest/meta-data/")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("http://192.168.0.5/admin")).toThrow(SsrfBlockedError);
    expect(() => assertPublicHttpUrlSync("https://metadata.google.internal/")).toThrow(SsrfBlockedError);
  });

  test("accepts public http(s) URLs", () => {
    expect(assertPublicHttpUrlSync("https://example.com/path").hostname).toBe("example.com");
    expect(assertPublicHttpUrlSync("http://1.1.1.1/").hostname).toBe("1.1.1.1");
  });
});

describe("assertPublicHttpUrl (DNS)", () => {
  test("resolves and allows example.com", async () => {
    const url = await assertPublicHttpUrl("https://example.com/");
    expect(url.hostname).toBe("example.com");
  });

  test("blocks hostnames that resolve to loopback when configured via literal path", async () => {
    await expect(assertPublicHttpUrl("http://127.0.0.1/")).rejects.toBeInstanceOf(SsrfBlockedError);
  });
});
