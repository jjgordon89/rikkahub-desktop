import { describe, expect, test } from "bun:test";
import { hashPassword, isSlowPasswordHash, legacyWebPasswordHash, verifyPassword } from "./password-hash";

describe("password hash", () => {
  test("new hashes are scrypt and verify", () => {
    const stored = hashPassword("correct horse");
    expect(isSlowPasswordHash(stored)).toBe(true);
    expect(stored).not.toContain("correct horse");
    expect(verifyPassword("correct horse", stored)).toBe(true);
    expect(verifyPassword("wrong", stored)).toBe(false);
  });

  test("legacy HMAC hashes still verify", () => {
    const stored = legacyWebPasswordHash("older");
    expect(isSlowPasswordHash(stored)).toBe(false);
    expect(verifyPassword("older", stored)).toBe(true);
    expect(verifyPassword("nope", stored)).toBe(false);
  });
});