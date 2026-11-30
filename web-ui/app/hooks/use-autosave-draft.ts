// hooks/use-autosave-draft.ts — Unified debounced draft autosave implementation (R8-2).
//
// History: settings sections (providers/assistants/search/proxy/data/extensions) each duplicated
// a "dirtyRef + debounce effect" boilerplate that unconditionally set dirtyRef=false on resolve —
// keystrokes landing in the save-start -> resolve window lost their dirty flag and were never persisted
// (rare locally, frequent over remote/Docker RTT). This hook extracts the savingRef triad as the single implementation.
//
// Semantics:
// - markDirty(): call on every edit. Marks dirty and (re)schedules debounced save; if a save is in flight,
//   also flags "editedDuringSave".
// - On save resolve: dirty = editedDuringSave. If true, immediately schedule another debounce round; else clean.
// - On save failure: stay dirty and wait for next edit to retry (no auto-reschedule to avoid retry storms).
// - reset(): call when switching entities / realigning form. Flushes any pending dirty edit within the debounce window
//   (contract: reset + setDraft(newEntity) happen synchronously before React re-renders, so the save closure still sees
//   the old draft), then clears pending state.
// - saveNow(): "ensure saved" before manual save / test connection. Serialized with in-flight saves.
// - discard(): call before deleting the current entity. Discards pending edits without flushing (flushing would resurrect
//   the deleted entity via POST) and awaits any in-flight save so DELETE cannot race a late POST.
// - Teardown: flushes any remaining dirty data on unmount.
//
// Domain 7-1 (UX review 3A) — surface failures instead of failing silently:
// - Explicit status: controller maintains a status state machine (idle -> pending -> saving -> saved/failed)
//   pushed via onStatusChange for <AutosaveStatus/> (saving / autosaved / failed + retry via saveNow).
// - No silent default: when onSaveError is omitted, useAutosaveDraft shows toast.error(settings:common.autosave_failed).
import * as React from "react";
import { toast } from "sonner";

import i18n from "~/i18n";

/** Autosave state machine: idle (unedited) -> pending (dirty, in debounce window) -> saving -> saved/failed. */
export type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "failed";

interface AutosaveScheduler {
  set: (fn: () => void, ms: number) => number;
  clear: (id: number) => void;
}

export interface AutosaveControllerOptions {
  /** Debounce delay in ms, default 700ms. */
  delayMs?: number;
  /** Error handler for debounced/teardown saves (manual saveNow throws directly to caller).
   *  When omitted, useAutosaveDraft falls back to a unified toast.error. */
  onSaveError?: (error: unknown) => void;
  /** Status transition callback (data source for <AutosaveStatus/>). */
  onStatusChange?: (status: AutosaveStatus) => void;
  /** Fake timer injection for tests. */
  scheduler?: AutosaveScheduler;
}

export interface AutosaveController {
  /** Call on every edit: mark dirty and (re)schedule debounced save. */
  markDirty: () => void;
  /** Switch edited entity / realign form: flush any pending debounced dirty edit first (see file header), then reset state. */
  reset: () => void;
  /** Call before deleting the current entity: discard pending edits (never flush) and await any in-flight save. */
  discard: () => Promise<void>;
  /** Whether there are unsaved edits (used by realignment effects to guard external value overwrites). */
  isDirty: () => boolean;
  /**
   * Save immediately (bypassing debounce). Only saves when dirty by default; force saves unconditionally
   * (e.g. before testing connection). Serialized with in-flight saves. Throws on failure.
   */
  saveNow: (options?: { force?: boolean }) => Promise<void>;
  /** Unmount: cancel timer; best-effort flush if still dirty (errors go to onSaveError). */
  flushOnTeardown: () => void;
}

export function createAutosaveController(
  save: () => Promise<void>,
  options: AutosaveControllerOptions = {},
): AutosaveController {
  const delayMs = options.delayMs ?? 700;
  const scheduler: AutosaveScheduler = options.scheduler ?? {
    set: (fn, ms) => window.setTimeout(fn, ms),
    clear: (id) => window.clearTimeout(id),
  };

  let dirty = false;
  let saving = false;
  let editedDuringSave = false;
  let timer: number | null = null;
  let inFlight: Promise<void> | null = null;
  let status: AutosaveStatus = "idle";

  const setStatus = (next: AutosaveStatus) => {
    if (status === next) return;
    status = next;
    options.onStatusChange?.(next);
  };

  const clearTimer = () => {
    if (timer !== null) {
      scheduler.clear(timer);
      timer = null;
    }
  };

  const runSave = (): Promise<void> => {
    saving = true;
    editedDuringSave = false;
    setStatus("saving");
    const attempt = (async () => {
      try {
        await save();
        // Edited during save window -> stay dirty and immediately schedule next round.
        dirty = editedDuringSave;
        if (dirty) schedule();
        else setStatus("saved");
      } catch (error) {
        dirty = true; // Stay dirty on failure; next edit retries
        setStatus("failed");
        throw error;
      } finally {
        saving = false;
        inFlight = null;
      }
    })();
    inFlight = attempt;
    return attempt;
  };

  const schedule = () => {
    clearTimer();
    timer = scheduler.set(() => {
      timer = null;
      // In-flight save still running: skip — its completion handler will reschedule if dirty.
      if (!dirty || saving) return;
      void runSave().catch((error) => options.onSaveError?.(error));
    }, delayMs);
  };

  return {
    markDirty() {
      dirty = true;
      if (saving) editedDuringSave = true;
      if (!saving) setStatus("pending");
      schedule();
    },
    reset() {
      clearTimer();
      // Before resetting for an entity switch, best-effort flush any dirty edit still in the debounce window
      // so clicking another item within 700ms doesn't silently drop keystrokes. The save closure still references
      // the old entity (see file header). Do not duplicate an already in-flight save.
      if (dirty && !saving) {
        void runSave().catch((error) => {
          options.onSaveError?.(error);
          // A flush failure belongs to the old entity; don't leave dirty=true for the new entity unless
          // the new entity was already edited during the failure window.
          dirty = editedDuringSave;
        });
      }
      dirty = false;
      editedDuringSave = false;
      // Reset status for the newly selected entity so old failed/saved state doesn't carry over.
      if (!saving) setStatus("idle");
    },
    async discard() {
      clearTimer();
      dirty = false;
      editedDuringSave = false;
      // Await in-flight save so a subsequent DELETE cannot race a late POST and resurrect the entity.
      while (inFlight) {
        try {
          await inFlight;
        } catch {
          // Errors from the in-flight save are already handled by its caller
        }
      }
      setStatus("idle");
    },
    isDirty: () => dirty,
    async saveNow({ force = false }: { force?: boolean } = {}) {
      clearTimer();
      // Serialize: wait for any in-flight save before deciding whether to save again.
      while (inFlight) {
        try {
          await inFlight;
        } catch {
          // Errors from the in-flight save are already handled by its initiator
        }
      }
      if (!force && !dirty) return;
      await runSave();
    },
    flushOnTeardown() {
      clearTimer();
      if (dirty && !saving) {
        void runSave().catch((error) => options.onSaveError?.(error));
      }
    },
  };
}

/**
 * React wrapper: reads latest save/onSaveError closures on each render (no extra ref needed)
 * and automatically calls flushOnTeardown on unmount.
 *
 * Extends the controller with a reactive `status` (AutosaveStatus) for `<AutosaveStatus/>`.
 * `errorLabel` (section name, e.g. "MCP" / "Lorebook") is used only for the default failure toast;
 * passing onSaveError takes full control of error presentation.
 */
export function useAutosaveDraft(
  save: () => Promise<void>,
  options?: Pick<AutosaveControllerOptions, "delayMs" | "onSaveError"> & {
    errorLabel?: string;
  },
): AutosaveController & { status: AutosaveStatus } {
  const saveRef = React.useRef(save);
  saveRef.current = save;
  const onSaveErrorRef = React.useRef(options?.onSaveError);
  onSaveErrorRef.current = options?.onSaveError;
  const errorLabelRef = React.useRef(options?.errorLabel);
  errorLabelRef.current = options?.errorLabel;
  const [status, setStatus] = React.useState<AutosaveStatus>("idle");
  const [controller] = React.useState(() =>
    createAutosaveController(() => saveRef.current(), {
      delayMs: options?.delayMs,
      onSaveError: (error) => {
        // Default to surfacing failures via toast when caller doesn't provide onSaveError.
        if (onSaveErrorRef.current) {
          onSaveErrorRef.current(error);
          return;
        }
        const label = errorLabelRef.current;
        const detail = error instanceof Error ? error.message : "";
        toast.error(
          label
            ? i18n.t("settings:common.autosave_failed_named", { name: label })
            : i18n.t("settings:common.autosave_failed"),
          detail ? { description: detail } : undefined,
        );
      },
      onStatusChange: setStatus,
    }),
  );
  React.useEffect(() => {
    return () => controller.flushOnTeardown();
  }, [controller]);
  return React.useMemo(() => Object.assign(controller, { status }), [controller, status]);
}
