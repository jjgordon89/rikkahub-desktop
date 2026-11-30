// components/input/message-queue-panel.tsx — Queued message preview strip
//
// Rendered inside the top attachment strip above the input card (shell in chat-input.tsx).
// Compact single-line truncated rows with max-h-32 scroll.
//
// Each item supports inline edit and remove. Pause banner only appears when halted
// (failed = warning, interrupted = neutral) with a one-click resume action.
//
// Server-authoritative via conversation SSE snapshot; local state only holds inline edit state.
import * as React from "react";
import { useTranslation } from "react-i18next";
import { CornerDownRight, Pause, Pencil, Play, Trash2, TriangleAlert } from "lucide-react";
import { toast } from "sonner";

import api from "~/services/api";
import { cn } from "~/lib/utils";
import type { MessageQueueSnapshotDto } from "~/types/dto";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";

interface MessageQueuePanelProps {
  conversationId: string;
  /** Queue snapshot from conversation SSE (null when empty; component renders nothing). */
  queue: MessageQueueSnapshotDto;
}

export const MessageQueuePanel = React.memo(function MessageQueuePanel({
  conversationId,
  queue,
}: MessageQueuePanelProps) {
  const { t } = useTranslation("input");
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [draft, setDraft] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const items = queue?.items ?? [];
  const held = queue?.held ?? null;

  // Close dangling edit state when queue clears or target item disappears.
  React.useEffect(() => {
    if (editingId && !items.some((it) => it.id === editingId)) {
      setEditingId(null);
      setDraft("");
    }
  }, [editingId, items]);

  const run = React.useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("queue.save"));
    } finally {
      setBusy(false);
    }
  }, [t]);

  const startEdit = (id: string, preview: string) => {
    setEditingId(id);
    setDraft(preview);
  };
  const commitEdit = () => {
    if (!editingId) return;
    const text = draft.trim();
    if (!text) {
      toast.info(t("queue.empty_message"));
      return;
    }
    const id = editingId;
    // Inline edit replaces plain text body; items with attachments hide the edit button.
    void run(async () => {
      await api.post(`conversations/${conversationId}/queue/${encodeURIComponent(id)}`, {
        parts: [{ type: "text", text }],
      });
      setEditingId(null);
      setDraft("");
    });
  };
  const cancelEdit = () => {
    setEditingId(null);
    setDraft("");
  };

  if (!queue || items.length === 0) return null;

  return (
    <div className="flex flex-col gap-0.5" data-testid="message-queue-panel">
      {/* Status row: only shown when paused (failed = warning, interrupted = neutral) */}
      {held ? (
        <div
          data-testid="message-queue-held"
          data-held={held}
          className={cn(
            "flex items-center gap-1.5 px-2 py-0.5 text-mini",
            held === "failed" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground",
          )}
        >
          {held === "failed" ? <TriangleAlert className="size-3.5 shrink-0" /> : <Pause className="size-3.5 shrink-0" />}
          <span className="min-w-0 flex-1 truncate">
            {held === "failed" ? t("queue.held_failed") : t("queue.held_interrupted")}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            className={cn(
              "h-5 shrink-0 gap-1 px-1.5 text-mini",
              held === "failed" ? "text-amber-600 hover:text-amber-700 dark:text-amber-400" : "text-foreground/80 hover:text-foreground",
            )}
            onClick={() => void run(() => api.post(`conversations/${conversationId}/queue/resume`))}
          >
            <Play className="size-3" />
            {t("queue.resume")}
          </Button>
        </div>
      ) : null}

      {/* Strict FIFO list; hide index badge when only one item is queued */}
      <ul className="flex max-h-32 flex-col overflow-y-auto">
        {items.map((item, index) => {
          const editing = editingId === item.id;
          return (
            <li
              key={item.id}
              className={cn(
                "group flex gap-1.5 rounded-lg px-2 transition-colors",
                editing ? "items-start py-1" : "items-center py-0.5",
                !editing && "hover:bg-[var(--ds-on-surface)]",
              )}
            >
              <CornerDownRight
                className={cn("size-3.5 shrink-0 text-muted-foreground/60", editing && "mt-1")}
              />
              {items.length > 1 ? (
                <span
                  className={cn(
                    "w-3 shrink-0 text-right text-mini tabular-nums text-muted-foreground/60",
                    editing && "mt-1",
                  )}
                >
                  {index + 1}
                </span>
              ) : null}
              {editing ? (
                <div className="min-w-0 flex-1">
                  <textarea
                    autoFocus
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        commitEdit();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        cancelEdit();
                      }
                    }}
                    rows={2}
                    className="w-full resize-none rounded-md border border-border bg-background px-2 py-1 text-compact outline-none focus:ring-2 focus:ring-ring/40"
                  />
                  <div className="mt-1 flex justify-end gap-1">
                    <Button size="xs" variant="ghost" className="text-mini" onClick={cancelEdit}>
                      {t("queue.cancel")}
                    </Button>
                    <Button size="xs" className="text-mini" disabled={busy} onClick={commitEdit}>
                      {t("queue.save")}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="min-w-0 flex-1 truncate text-compact leading-4.5 text-muted-foreground">
                    {item.preview || (
                      <span className="italic">{t("queue.attachment")}</span>
                    )}
                  </p>
                  {/* Keep actions subtly visible at rest so edit/remove are discoverable */}
                  <div className="flex shrink-0 items-center gap-0.5 opacity-70 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    {/* Items with attachments cannot be edited inline; remove only */}
                    {!item.hasAttachments ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => startEdit(item.id, item.preview)}
                            className="flex size-5 items-center justify-center rounded text-[var(--ds-icon)] transition-colors hover:bg-accent hover:text-foreground"
                          >
                            <Pencil className="size-3" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>{t("queue.edit")}</TooltipContent>
                      </Tooltip>
                    ) : null}
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void run(() =>
                              api.delete(`conversations/${conversationId}/queue/${encodeURIComponent(item.id)}`),
                            )
                          }
                          className="flex size-5 items-center justify-center rounded text-[var(--ds-icon)] transition-colors hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent>{t("queue.remove")}</TooltipContent>
                    </Tooltip>
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
});
