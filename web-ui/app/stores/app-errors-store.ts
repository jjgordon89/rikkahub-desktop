// Application error channel store: subscribes to error events, routes toasts by severity,
// and holds the error center snapshot for the logs page.
// Initial snapshots populate the store silently; only incremental app_error events toast.
// Storm suppression (30s dedup per domain+message) is handled on the backend.
import { useEffect } from "react";
import { create } from "zustand";
import { toast } from "sonner";

import api from "~/services/api";
import { onAppEvent } from "~/services/app-events";
import i18n from "~/i18n";
import type { AppErrorDto } from "~/types";

interface AppErrorsStoreState {
  errors: AppErrorDto[];
  setErrors: (errors: AppErrorDto[]) => void;
  pushError: (entry: AppErrorDto) => void;
  clearErrors: () => Promise<void>;
  /**
   * Record a frontend-caught error locally using the same 30s domain+message dedup window.
   * Returns true if a new entry was added, false if merged (so callers can skip duplicate toasts).
   */
  reportLocalError: (entry: AppErrorDto) => boolean;
}

/** Matches the backend error center storm-suppression window (observability/app-errors). */
const LOCAL_MERGE_WINDOW_MS = 30_000;

export const useAppErrorsStore = create<AppErrorsStoreState>((set) => ({
  errors: [],
  setErrors: (errors) => set({ errors }),
  pushError: (entry) => set((s) => ({ errors: [entry, ...s.errors].slice(0, 200) })),
  clearErrors: async () => {
    set({ errors: [] });
    try {
      await api.post("errors/clear", {});
    } catch {
      // Best-effort clear; local state clears immediately and reconnect snapshot reconciles
    }
  },
  reportLocalError: (entry) => {
    let merged = false;
    set((s) => {
      // Check the latest matching domain+message entry; window anchors on its `at` (non-sliding)
      // so a sustained storm produces at most one new entry + toast every 30s.
      const index = s.errors.findIndex(
        (item) => item.domain === entry.domain && item.message === entry.message,
      );
      const existing = index >= 0 ? s.errors[index] : undefined;
      if (existing && entry.at - existing.at < LOCAL_MERGE_WINDOW_MS) {
        merged = true;
        const errors = [...s.errors];
        errors[index] = { ...existing, count: existing.count + entry.count };
        return { errors };
      }
      return { errors: [entry, ...s.errors].slice(0, 200) };
    });
    return !merged;
  },
}));

/** User-visible text for an error entry: renders by i18n code when present, falling back to raw message. */
export function appErrorText(entry: AppErrorDto): string {
  if (!entry.code) return entry.message;
  return i18n.t(`settings:app_errors.codes.${entry.code}`, {
    ...entry.params,
    defaultValue: entry.message,
  });
}

function routeToast(entry: AppErrorDto) {
  const text = appErrorText(entry);
  const suffix = entry.count > 1 ? ` (×${entry.count})` : "";
  if (entry.severity === "error") toast.error(text + suffix);
  else if (entry.severity === "warn") toast.warning(text + suffix);
  // Info-level entries go to the error center only without toasting
}

/** Subscribe to app error events (called once in root) over the shared /api/events channel.
 *  Snapshots replay on reconnect; incremental app_error events do not (avoiding duplicate toasts). */
export function useAppErrorsSubscription() {
  const setErrors = useAppErrorsStore((s) => s.setErrors);
  const pushError = useAppErrorsStore((s) => s.pushError);

  useEffect(() => {
    const offSnapshot = onAppEvent("app_errors_snapshot", (data) => setErrors(data.errors));
    const offPush = onAppEvent("app_error", (data) => {
      pushError(data.error);
      routeToast(data.error);
    });
    return () => {
      offSnapshot();
      offPush();
    };
  }, [setErrors, pushError]);
}
