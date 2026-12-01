// 6-1 regression: request log sanitization — sensitive headers and URL query credentials must not enter logs in plaintext.
import { describe, expect, test } from "bun:test";

import { sanitizeLogHeaders, sanitizeLogUrl } from "./logs";

describe("sanitizeLogHeaders(6-1)", () => {
  test("Authorization Bearer preserves scheme and masks token body", () => {
    const out = sanitizeLogHeaders({ Authorization: "Bearer sk-abcdefghijklmnop" });
    expect(out.Authorization).toBe("Bearer sk-***nop");
    expect(out.Authorization).not.toContain("abcdefghijklm");
  });

  test("masks Basic credentials (SearXNG username/password)", () => {
    const out = sanitizeLogHeaders({ authorization: "Basic dXNlcjpwYXNzd29yZA==" });
    expect(out.authorization).toMatch(/^Basic .{2,3}\*\*\*.{2,3}$/);
  });

  test("masks x-api-key, X-Subscription-Token, and custom token headers", () => {
    const out = sanitizeLogHeaders({
      "x-api-key": "tvly-1234567890abcdef",
      "X-Subscription-Token": "BSA9876543210",
      "x-custom-auth-token": "secret-value-here",
    });
    expect(out["x-api-key"]).toBe("tvl***def");
    expect(out["X-Subscription-Token"]).toBe("BSA***210");
    expect(out["x-custom-auth-token"]).toBe("sec***ere");
  });

  test("preserves ordinary headers as-is", () => {
    const out = sanitizeLogHeaders({
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "User-Agent": "RikkaHub/1.0",
    });
    expect(out["Content-Type"]).toBe("application/json");
    expect(out.Accept).toBe("text/event-stream");
    expect(out["User-Agent"]).toBe("RikkaHub/1.0");
  });

  test("does not expose short keys in full", () => {
    const out = sanitizeLogHeaders({ "api-key": "abcd" });
    expect(out["api-key"]).toBe("a***");
  });
});

describe("sanitizeLogUrl(6-1)", () => {
  test("masks Google-style ?key= while preserving other query params", () => {
    const url = "https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyABCDEF123456&pageSize=50";
    const out = sanitizeLogUrl(url);
    expect(out).not.toContain("AIzaSyABCDEF123456");
    expect(out).toContain("key=AIz***456");
    expect(out).toContain("pageSize=50");
  });

  test("masks access_token and api_key variants", () => {
    const out = sanitizeLogUrl("https://api.example.com/v1?api_key=abcdefgh1234&access_token=tok_9876543210");
    expect(out).not.toContain("abcdefgh1234");
    expect(out).not.toContain("tok_9876543210");
  });

  test("masks URL userinfo password", () => {
    const out = sanitizeLogUrl("https://user:supersecret@searx.example.com/search?q=hi");
    expect(out).not.toContain("supersecret");
    expect(out).toContain("q=hi");
  });

  test("returns URLs without sensitive params untouched (no URL re-serialization)", () => {
    const url = "https://api.openai.com/v1/chat/completions";
    expect(sanitizeLogUrl(url)).toBe(url);
  });

  test("returns invalid URLs as-is without throwing", () => {
    expect(sanitizeLogUrl("not a url")).toBe("not a url");
  });
});
