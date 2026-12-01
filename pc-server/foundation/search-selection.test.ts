// search-selection.test.ts — Global active search service selection after deletion (shared frontend/backend contract).
import { describe, expect, test } from "bun:test";

import { searchSelectionAfterDelete } from "./search-selection";

const list = (...ids: string[]) => ids.map((id) => ({ id }));

describe("searchSelectionAfterDelete", () => {
  test("deleting item before current: keeps current service, shifts index left", () => {
    expect(searchSelectionAfterDelete(list("a", "b", "c"), 2, "a")).toBe(1);
  });

  test("deleting item after current: index unchanged", () => {
    expect(searchSelectionAfterDelete(list("a", "b", "c"), 0, "c")).toBe(0);
  });

  test("deleting current service: falls back to next item, or previous if at end", () => {
    expect(searchSelectionAfterDelete(list("a", "b", "c"), 1, "b")).toBe(1);
    expect(searchSelectionAfterDelete(list("a", "b", "c"), 2, "c")).toBe(1);
  });

  test("deleting last item or unknown id stays in bounds", () => {
    expect(searchSelectionAfterDelete(list("a"), 0, "a")).toBe(0);
    expect(searchSelectionAfterDelete(list("a", "b"), 5, "zzz")).toBe(1);
  });
});
