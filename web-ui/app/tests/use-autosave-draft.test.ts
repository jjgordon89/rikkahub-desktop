// use-autosave-draft.test.ts — Autosave draft regression tests (keystrokes during in-flight saves are never lost).
import { describe, expect, test } from "bun:test";

import { createAutosaveController } from "~/hooks/use-autosave-draft";

/** Fake timer scheduler: manually fire due callbacks to assert rescheduling and cleanup. */
function fakeScheduler() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    set(fn: () => void, _ms: number): number {
      const id = nextId++;
      pending.set(id, fn);
      return id;
    },
    clear(id: number) {
      pending.delete(id);
    },
    /** Fire all pending timers (detaching before invocation to simulate expiry). */
    fire() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) fn();
    },
    get count() {
      return pending.size;
    },
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((res) => setTimeout(res, 0));

describe("createAutosaveController", () => {
  test("edit -> debounce fires -> saves once and becomes clean", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.markDirty();
    expect(scheduler.count).toBe(1);
    scheduler.fire();
    await tick();
    expect(saves).toBe(1);
    expect(ctl.isDirty()).toBe(false);
  });

  test("consecutive edits reschedule timer and save only once", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.markDirty();
    ctl.markDirty();
    ctl.markDirty();
    expect(scheduler.count).toBe(1); // each markDirty clears old timer and schedules a new one
    scheduler.fire();
    await tick();
    expect(saves).toBe(1);
  });

  test("core regression: edits during in-flight save stay dirty and reschedule a second save", async () => {
    const scheduler = fakeScheduler();
    const savedValues: string[] = [];
    let value = "a";
    const gate = deferred();
    let block = true;
    const ctl = createAutosaveController(async () => {
      const snapshot = value;
      if (block) await gate.promise;
      savedValues.push(snapshot);
    }, { scheduler });

    ctl.markDirty();
    scheduler.fire(); // save started (paused on gate)
    await tick();

    // Keystrokes during in-flight save
    value = "ab";
    ctl.markDirty();
    expect(ctl.isDirty()).toBe(true);

    // Debounce from in-flight edit fires before save finishes -> skip and let completion reschedule
    scheduler.fire();
    await tick();
    expect(savedValues).toEqual([]);

    block = false;
    gate.resolve();
    await tick();
    expect(savedValues).toEqual(["a"]);
    // Must remain dirty and reschedule a follow-up save
    expect(ctl.isDirty()).toBe(true);
    expect(scheduler.count).toBe(1);

    scheduler.fire();
    await tick();
    expect(savedValues).toEqual(["a", "ab"]);
    expect(ctl.isDirty()).toBe(false);
  });

  test("save failure: stays dirty without auto-rescheduling; retries on next edit", async () => {
    const scheduler = fakeScheduler();
    let attempts = 0;
    let fail = true;
    const errors: unknown[] = [];
    const ctl = createAutosaveController(
      async () => {
        attempts++;
        if (fail) throw new Error("boom");
      },
      { scheduler, onSaveError: (error) => errors.push(error) },
    );

    ctl.markDirty();
    scheduler.fire();
    await tick();
    expect(attempts).toBe(1);
    expect(errors).toHaveLength(1);
    expect(ctl.isDirty()).toBe(true);
    expect(scheduler.count).toBe(0); // do not auto-reschedule to avoid failure loops

    fail = false;
    ctl.markDirty();
    scheduler.fire();
    await tick();
    expect(attempts).toBe(2);
    expect(ctl.isDirty()).toBe(false);
  });

  test("reset: flushes dirty edits within debounce window before clearing state", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.markDirty();
    ctl.reset(); // switching items within 700ms window must flush instead of dropping
    await tick();
    expect(saves).toBe(1);
    expect(ctl.isDirty()).toBe(false);
    expect(scheduler.count).toBe(0);
    scheduler.fire();
    await tick();
    expect(saves).toBe(1); // timer cleared, no duplicate save
  });

  test("reset: when clean, only clears timer without saving", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.reset();
    await tick();
    expect(saves).toBe(0);
    expect(scheduler.count).toBe(0);
  });

  test("reset: does not start a concurrent save when one is already in flight", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const gate = deferred();
    const ctl = createAutosaveController(async () => {
      saves++;
      await gate.promise;
    }, { scheduler });

    ctl.markDirty();
    scheduler.fire(); // first save in flight
    await tick();
    ctl.markDirty(); // edit while save is in flight
    ctl.reset(); // switching items must not start a concurrent save
    expect(saves).toBe(1);
    gate.resolve();
    await tick();
    expect(saves).toBe(1);
  });

  test("saveNow serializes with in-flight save and flushes follow-up if needed", async () => {
    const scheduler = fakeScheduler();
    const savedValues: string[] = [];
    let value = "a";
    const gate = deferred();
    let block = true;
    const ctl = createAutosaveController(async () => {
      const snapshot = value;
      if (block) await gate.promise;
      savedValues.push(snapshot);
    }, { scheduler });

    ctl.markDirty();
    scheduler.fire(); // first save in flight
    await tick();
    value = "ab";
    ctl.markDirty();

    const manual = ctl.saveNow(); // waits for first save, then flushes second
    block = false;
    gate.resolve();
    await manual;
    expect(savedValues).toEqual(["a", "ab"]);
    expect(ctl.isDirty()).toBe(false);
  });

  test("saveNow: skips when clean unless force is true", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    await ctl.saveNow();
    expect(saves).toBe(0);
    await ctl.saveNow({ force: true });
    expect(saves).toBe(1);
  });

  test("saveNow: rethrows on failure and stays dirty", async () => {
    const scheduler = fakeScheduler();
    const ctl = createAutosaveController(async () => {
      throw new Error("boom");
    }, { scheduler });

    ctl.markDirty();
    expect(ctl.saveNow()).rejects.toThrow("boom");
    await tick();
    expect(ctl.isDirty()).toBe(true);
  });

  test("flushOnTeardown: best-effort flush of dirty state on unmount", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.markDirty();
    ctl.flushOnTeardown();
    await tick();
    expect(saves).toBe(1);
    expect(scheduler.count).toBe(0);
  });

  test("discard: drops dirty edits without saving (used before delete to prevent resurrection)", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const ctl = createAutosaveController(async () => {
      saves++;
    }, { scheduler });

    ctl.markDirty();
    await ctl.discard();
    expect(saves).toBe(0);
    expect(ctl.isDirty()).toBe(false);
    expect(scheduler.count).toBe(0);
    scheduler.fire();
    await tick();
    expect(saves).toBe(0);
  });

  test("discard: awaits in-flight save without scheduling a follow-up save", async () => {
    const scheduler = fakeScheduler();
    let saves = 0;
    const gate = deferred();
    const ctl = createAutosaveController(async () => {
      saves++;
      await gate.promise;
    }, { scheduler });

    ctl.markDirty();
    scheduler.fire(); // first save in flight
    await tick();
    ctl.markDirty(); // in-flight edit must not be saved after discard

    let settled = false;
    const discarding = ctl.discard().then(() => {
      settled = true;
    });
    await tick();
    expect(settled).toBe(false); // discard waits while save is in flight

    gate.resolve();
    await discarding;
    await tick();
    expect(saves).toBe(1); // only the in-flight save, no follow-up
    expect(ctl.isDirty()).toBe(false);
    expect(scheduler.count).toBe(0);
  });

  test("reset: flush failure does not leak dirty state to the next entity", async () => {
    const scheduler = fakeScheduler();
    const errors: unknown[] = [];
    const ctl = createAutosaveController(
      async () => {
        throw new Error("boom");
      },
      { scheduler, onSaveError: (error) => errors.push(error) },
    );

    ctl.markDirty();
    ctl.reset(); // flush fails
    await tick();
    expect(errors).toHaveLength(1);
    expect(ctl.isDirty()).toBe(false); // failure belongs to old entity, new entity starts clean
  });

  // Status state machine backing <AutosaveStatusRow/>: failures must land in `failed`.
  test("status machine: idle->pending->saving->saved, failure->failed, saveNow retry->saved", async () => {
    const scheduler = fakeScheduler();
    const seen: string[] = [];
    let fail = false;
    const ctl = createAutosaveController(
      async () => {
        if (fail) throw new Error("offline");
      },
      { scheduler, onStatusChange: (s) => seen.push(s), onSaveError: () => {} },
    );

    ctl.markDirty();
    expect(seen).toEqual(["pending"]); // dirty enters pending during debounce
    scheduler.fire();
    await tick();
    expect(seen).toEqual(["pending", "saving", "saved"]); // full success transition

    fail = true;
    ctl.markDirty();
    scheduler.fire();
    await tick();
    expect(seen.at(-1)).toBe("failed"); // failure must land in failed

    fail = false;
    await ctl.saveNow(); // retry path from status row
    expect(seen.at(-1)).toBe("saved");
  });
});
