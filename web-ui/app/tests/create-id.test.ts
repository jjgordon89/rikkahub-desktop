// create-id.test.ts — regression tests for createId() in secure and insecure contexts
import { afterEach, describe, expect, test } from "bun:test";
import { createId } from "~/lib/id";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Temporarily replaces globalThis.crypto to simulate insecure browser contexts and verify fallback chain.
const originalCrypto = globalThis.crypto;
afterEach(() => {
  Object.defineProperty(globalThis, "crypto", { value: originalCrypto, configurable: true, writable: true });
});

function stubCrypto(impl: Partial<Crypto> | undefined) {
  Object.defineProperty(globalThis, "crypto", { value: impl, configurable: true, writable: true });
}

describe("createId", () => {
  test("default (randomUUID available) produces unique valid v4 UUIDs", () => {
    const a = createId();
    const b = createId();
    expect(a).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });

  test("insecure context (no randomUUID, getRandomValues available) falls back cleanly", () => {
    stubCrypto({ getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto) } as Partial<Crypto>);
    const a = createId();
    const b = createId();
    expect(a).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });

  test("missing crypto falls back to Math.random and still produces unique v4-shaped UUIDs", () => {
    stubCrypto(undefined);
    const a = createId();
    const b = createId();
    expect(a).toMatch(UUID_V4);
    expect(a).not.toBe(b);
  });
});
