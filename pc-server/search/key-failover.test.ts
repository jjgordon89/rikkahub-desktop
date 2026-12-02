// search/key-failover.test.ts — Unit tests for multi-key split/failover helpers.
import { describe, expect, test } from "bun:test";
import {
  isSearchKeyError,
  maskSearchKey,
  SearchKeyError,
  splitSearchApiKeys,
  throwSearchStatus,
  withSearchKeyFailover,
} from "./key-failover";

describe("splitSearchApiKeys", () => {
  test("splits on whitespace and commas and dedupes in order", () => {
    expect(splitSearchApiKeys("a, b  a,c")).toEqual(["a", "b", "c"]);
  });

  test("returns empty for blank input", () => {
    expect(splitSearchApiKeys("  , , ")).toEqual([]);
  });
});

describe("withSearchKeyFailover", () => {
  test("tries next key on SearchKeyError and returns first success", async () => {
    const tried: string[] = [];
    const value = await withSearchKeyFailover("k1,k2", async (key) => {
      tried.push(key);
      if (key === "k1") throw new SearchKeyError(401, "bad");
      return `ok:${key}`;
    });
    expect(value).toBe("ok:k2");
    expect(tried).toEqual(["k1", "k2"]);
  });

  test("rethrows non-key errors without trying further keys", async () => {
    await expect(
      withSearchKeyFailover("k1,k2", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
  });
});

describe("throwSearchStatus / maskSearchKey", () => {
  test("maps retryable statuses to SearchKeyError", () => {
    expect(isSearchKeyError(429)).toBe(true);
    expect(() => throwSearchStatus(403, "denied")).toThrow(SearchKeyError);
    expect(() => throwSearchStatus(500, "server")).toThrow("server");
  });

  test("masks keys for display", () => {
    expect(maskSearchKey("abcd")).toBe("a***");
    expect(maskSearchKey("abcdefgh")).toBe("ab***gh");
    expect(maskSearchKey("abcdefghijkl")).toBe("abc***jkl");
  });
});
