// app-errors-store.test.ts — Regression tests for 30s local error storm coalescing.
import { beforeEach, describe, expect, test } from "bun:test";

import { useAppErrorsStore } from "~/stores/app-errors-store";
import type { AppErrorDto } from "~/types";

function entry(overrides: Partial<AppErrorDto> = {}): AppErrorDto {
  return {
    id: crypto.randomUUID(),
    at: Date.now(),
    count: 1,
    severity: "error",
    domain: "internal",
    message: "boom",
    ...overrides,
  };
}

describe("reportLocalError storm coalescing", () => {
  beforeEach(() => {
    useAppErrorsStore.setState({ errors: [] });
  });

  test("returns true and enqueues new entry", () => {
    const isNew = useAppErrorsStore.getState().reportLocalError(entry());
    expect(isNew).toBe(true);
    expect(useAppErrorsStore.getState().errors).toHaveLength(1);
  });

  test("coalesces same domain+message within 30s and returns false", () => {
    const base = Date.now();
    const store = useAppErrorsStore.getState();
    expect(store.reportLocalError(entry({ at: base }))).toBe(true);
    expect(store.reportLocalError(entry({ at: base + 10_000 }))).toBe(false);
    expect(store.reportLocalError(entry({ at: base + 20_000 }))).toBe(false);
    const errors = useAppErrorsStore.getState().errors;
    expect(errors).toHaveLength(1);
    expect(errors[0]!.count).toBe(3);
  });

  test("window is anchored to first entry: creates new entry after 30s", () => {
    const base = Date.now();
    const store = useAppErrorsStore.getState();
    store.reportLocalError(entry({ at: base }));
    store.reportLocalError(entry({ at: base + 10_000 })); // Coalesces without sliding window
    expect(store.reportLocalError(entry({ at: base + 31_000 }))).toBe(true);
    expect(useAppErrorsStore.getState().errors).toHaveLength(2);
  });

  test("does not coalesce different messages", () => {
    const store = useAppErrorsStore.getState();
    store.reportLocalError(entry({ message: "a" }));
    expect(store.reportLocalError(entry({ message: "b" }))).toBe(true);
    expect(useAppErrorsStore.getState().errors).toHaveLength(2);
  });
});
