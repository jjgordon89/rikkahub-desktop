import { describe, expect, test } from "bun:test";
import { assertPublicHttpUrl, isBlockedIpAddress } from "./public-url";

describe("isBlockedIpAddress", () => {
  test("blocks loopback, private, link-local, and metadata ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1"]) {
      expect(isBlockedIpAddress(ip)).toBe(true);
    }
  });

  test("blocks IPv4-mapped loopback", () => {
    expect(isBlockedIpAddress("::ffff:127.0.0.1")).toBe(true);
  });

  test("allows a public address", () => {
    expect(isBlockedIpAddress("1.1.1.1")).toBe(false);
    expect(isBlockedIpAddress("8.8.8.8")).toBe(false);
  });
});

describe("assertPublicHttpUrl", () => {
  test("rejects non-http schemes, credentials, and local names", async () => {
    await expect(assertPublicHttpUrl("file:///etc/passwd")).rejects.toThrow(/http/);
    await expect(assertPublicHttpUrl("http://user:pass@example.com/")).rejects.toThrow(/credentials/);
    await expect(assertPublicHttpUrl("http://127.0.0.1/")).rejects.toThrow(/non-public/);
    await expect(assertPublicHttpUrl("http://169.254.169.254/latest/meta-data")).rejects.toThrow(/non-public/);
    await expect(assertPublicHttpUrl("http://localhost/secret")).rejects.toThrow(/internal/);
    await expect(assertPublicHttpUrl("http://metadata.google.internal/")).rejects.toThrow(/internal/);
  });

  test("accepts a public IP literal", async () => {
    const url = await assertPublicHttpUrl("https://1.1.1.1/path");
    expect(url.hostname).toBe("1.1.1.1");
  });
});
