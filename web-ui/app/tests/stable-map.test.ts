// Regression test for code-block remounting during streaming: citation map must compare by value
// and reuse the previous reference when unchanged, avoiding remounting code blocks on every frame.
import { describe, expect, test } from "bun:test";

import { mapsShallowEqual } from "~/lib/stable-map";

describe("mapsShallowEqual", () => {
  test("identical reference is equal", () => {
    const m = new Map([["a", 1]]);
    expect(mapsShallowEqual(m, m)).toBe(true);
  });

  test("different references with same content are equal (common during streaming)", () => {
    expect(
      mapsShallowEqual(
        new Map([
          ["1", "https://a.example"],
          ["s2", "https://b.example"],
        ]),
        new Map([
          ["1", "https://a.example"],
          ["s2", "https://b.example"],
        ]),
      ),
    ).toBe(true);
  });

  test("empty Maps are equal", () => {
    expect(mapsShallowEqual(new Map(), new Map())).toBe(true);
  });

  test("different values are not equal", () => {
    expect(mapsShallowEqual(new Map([["a", 1]]), new Map([["a", 2]]))).toBe(false);
  });

  test("different key sets are not equal", () => {
    expect(mapsShallowEqual(new Map([["a", 1]]), new Map([["b", 1]]))).toBe(false);
    expect(
      mapsShallowEqual(new Map([["a", 1]]), new Map([["a", 1], ["b", 2]])),
    ).toBe(false);
  });
});
