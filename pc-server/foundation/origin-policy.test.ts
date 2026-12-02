import { describe, expect, test } from "bun:test";
import { isAllowedApiOrigin } from "./origin-policy";

describe("isAllowedApiOrigin", () => {
  test("loopback bind allows local and Tauri origins only", () => {
    expect(isAllowedApiOrigin(null, "127.0.0.1:17455", true)).toBe(true);
    expect(isAllowedApiOrigin("http://localhost:5173", "127.0.0.1:17455", true)).toBe(true);
    expect(isAllowedApiOrigin("http://127.0.0.1:17455", "127.0.0.1:17455", true)).toBe(true);
    expect(isAllowedApiOrigin("tauri://localhost", "127.0.0.1:17455", true)).toBe(true);
    expect(isAllowedApiOrigin("http://tauri.localhost", "127.0.0.1:17455", true)).toBe(true);
    expect(isAllowedApiOrigin("null", "127.0.0.1:17455", true)).toBe(false);
    expect(isAllowedApiOrigin("https://evil.example", "evil.example", true)).toBe(false);
    expect(isAllowedApiOrigin("http://evil.example:17455", "evil.example:17455", true)).toBe(false);
  });

  test("exposed bind still allows a same-host browser origin", () => {
    expect(isAllowedApiOrigin("http://192.168.1.20:8080", "192.168.1.20:8080", false)).toBe(true);
    expect(isAllowedApiOrigin("https://rikka.example.com", "rikka.example.com", false)).toBe(true);
    expect(isAllowedApiOrigin("https://evil.example", "rikka.example.com", false)).toBe(false);
  });
});
