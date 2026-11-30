import * as React from "react";
import { useTranslation } from "react-i18next";
import { FoldVertical, Loader2, ShieldAlert } from "lucide-react";

import { useConversationEngineStatus } from "~/stores/conversation-store";
import { useCompressStore, useConversationCompressing } from "~/stores/compress-store";

/** Elapsed seconds re-rendered every second (returns null when startedAt is unset). */
function useElapsedSeconds(startedAt: number | undefined): number | null {
  const [, forceTick] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (startedAt === undefined) return;
    const timer = setInterval(forceTick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === undefined) return null;
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

// Transient conversation status bar (compacting / retrying / awaiting approval), driven by
// conversation SSE engine-status frames. Narrow selector avoids re-rendering on streaming deltas.
export function EngineStatusBar({ conversationId }: { conversationId: string | null }) {
  const { t } = useTranslation("page");
  const status = useConversationEngineStatus(conversationId);
  // Elapsed timer is active during compaction and approval-wait phases (not transient retries).
  // Hook must be called before any conditional return.
  const elapsed = useElapsedSeconds(
    status?.phase === "compacting" || status?.phase === "awaiting_approval"
      ? status.startedAt
      : undefined,
  );
  // Abortable only during manual compaction when this client holds an AbortController.
  // Automatic pi compaction has no local handle and should not be interrupted by Esc.
  const cancellable = useConversationCompressing(conversationId);
  const canInterrupt = status?.phase === "compacting" && cancellable;

  // Esc to interrupt (bubble phase + defaultPrevented check so dialogs/menus take precedence).
  // Server guarantees aborted compaction leaves the original context intact.
  React.useEffect(() => {
    if (!canInterrupt || !conversationId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      useCompressStore.getState().cancel(conversationId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canInterrupt, conversationId]);

  if (!status) return null;

  const text =
    status.phase === "retrying"
      ? t("conversations.engine_status.retrying", {
          attempt: status.attempt ?? 1,
          max: status.maxAttempts ?? 1,
        })
      : status.phase === "awaiting_approval"
        ? t("conversations.awaiting_approval.status")
        : status.reason === "threshold" || status.reason === "overflow"
          ? t("conversations.engine_status.compacting_auto")
          : status.progress
            ? t("conversations.engine_status.compacting_progress", {
                current: status.progress.current,
                total: status.progress.total,
              })
            : t("conversations.engine_status.compacting");

  // Live elapsed timer using server-authoritative start time; approval phase uses "waited" wording.
  const ns = status.phase === "awaiting_approval" ? "awaiting_approval" : "engine_status";
  const elapsedText =
    elapsed === null
      ? null
      : elapsed >= 60
        ? t(`conversations.${ns}.elapsed_minutes`, {
            minutes: Math.floor(elapsed / 60),
            seconds: elapsed % 60,
          })
        : t(`conversations.${ns}.elapsed_seconds`, { seconds: elapsed });

  // Inline status bar aligned with the message column: collapse icon + pulse for compacting,
  // spinner for retrying.
  return (
    <div className="mx-auto mb-2 flex w-full max-w-3xl items-center gap-2 px-4 text-muted-foreground text-xs">
      {status.phase === "retrying" ? (
        <Loader2 className="size-3.5 shrink-0 animate-spin" />
      ) : status.phase === "awaiting_approval" ? (
        <ShieldAlert className="size-3.5 shrink-0 text-warning" />
      ) : (
        <FoldVertical className="size-3.5 shrink-0" />
      )}
      <span className="animate-pulse">{text}</span>
      {elapsedText ? <span className="shrink-0">· {elapsedText}</span> : null}
      {canInterrupt && conversationId ? (
        <button
          type="button"
          onClick={() => useCompressStore.getState().cancel(conversationId)}
          className="shrink-0 rounded px-1.5 py-0.5 text-muted-foreground/80 transition-colors hover:bg-muted hover:text-foreground"
        >
          {t("conversations.engine_status.interrupt")}
        </button>
      ) : null}
    </div>
  );
}
