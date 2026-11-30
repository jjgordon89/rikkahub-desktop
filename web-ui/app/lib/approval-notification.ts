// lib/approval-notification.ts — Desktop notifications when a tool call awaits approval.
//
// Trigger chain: approval pending -> backend emits engine_status(awaiting_approval) ->
// conversation-store.engineStatus updates -> this module notifies only on transition into awaiting_approval
// while the window is unfocused/minimized/hidden. Clicking the notification focuses the main window.
//
// Environments: Tauri uses plugin-notification; browser falls back to Web Notification API (silently skipped if denied/unsupported).
//
// Deduplication: keyed by startedAt so SSE reconnect snapshots for the same wait don't re-notify.
import * as React from "react";

import i18n from "~/i18n";
import { useConversationStore } from "~/stores/conversation-store";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Focus the main window (show -> unminimize -> focus). */
async function focusMainWindow(): Promise<void> {
  if (!isTauri()) {
    window.focus();
    return;
  }
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    await win.show();
    if (await win.isMinimized()) await win.unminimize();
    await win.setFocus();
  } catch {
    // Best-effort window focus; failures don't block notifications.
  }
}

/** Whether the window is hidden/minimized/unfocused so the user can't see the approval card. */
async function windowNotVisible(): Promise<boolean> {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return true;
  if (!isTauri()) return !document.hasFocus();
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (await win.isMinimized()) return true;
    return !(await win.isFocused());
  } catch {
    return !document.hasFocus();
  }
}

/** Send a localized "awaiting approval" system notification that focuses the main window on click. */
async function sendApprovalNotification(title: string, body: string): Promise<void> {
  if (isTauri()) {
    try {
      const notification = await import("@tauri-apps/plugin-notification");
      let granted = await notification.isPermissionGranted();
      if (!granted) {
        granted = (await notification.requestPermission()) === "granted";
      }
      if (!granted) return;
      // Tauri plugin-notification relies on OS default click activation (Windows toast activates the app window).
      notification.sendNotification({ title, body });
    } catch {
      // Plugin unavailable: silently degrade (amber status dot still indicates pending approval).
    }
    return;
  }
  // Browser fallback: Web Notification API; silently skip if denied or unsupported.
  if (typeof Notification === "undefined") return;
  try {
    if (Notification.permission === "default") await Notification.requestPermission();
    if (Notification.permission !== "granted") return;
    const n = new Notification(title, { body, tag: "rikkahub-awaiting-approval" });
    n.onclick = () => {
      void focusMainWindow();
      n.close();
    };
  } catch {
    // Notification construction failed (some environments require user gesture): silently degrade.
  }
}

/** Mounted once in AppContent: subscribes to engineStatus and sends desktop notifications when awaiting approval while hidden. */
export function useApprovalNotifications(): void {
  React.useEffect(() => {
    let disposed = false;
    // Already-notified "conversationId:startedAt" keys to prevent duplicate alerts.
    const notified = new Set<string>();
    const unsubscribe = useConversationStore.subscribe((state, prev) => {
      if (disposed) return;
      const current = state.engineStatus;
      if (current === prev.engineStatus) return;
      for (const [id, status] of Object.entries(current)) {
        if (status.phase !== "awaiting_approval") continue;
        const key = `${id}:${status.startedAt}`;
        if (notified.has(key)) continue;
        notified.add(key);
        void (async () => {
          if (!(await windowNotVisible())) return;
          const conversationTitle =
            useConversationStore.getState().entries[id]?.detail?.title?.trim() || "";
          const title = i18n.t("page:conversations.awaiting_approval.notification_title");
          const bodyParts = [
            conversationTitle,
            status.summary ? i18n.t("page:conversations.awaiting_approval.notification_body", { summary: status.summary }) : null,
          ].filter(Boolean);
          await sendApprovalNotification(title, bodyParts.join(" · "));
        })();
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, []);
}
