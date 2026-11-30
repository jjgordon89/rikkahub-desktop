import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { useMemoryStore, useSettingsStore } from "~/stores";
import { cn } from "~/lib/utils";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "~/components/ui/dialog";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "~/components/ui/tooltip";
import { Brain, Globe, Bot, X, Check, Loader2 } from "lucide-react";
import { Textarea } from "~/components/ui/textarea";
import api from "~/services/api";
import { confirmDialog } from "~/stores/confirm-store";
import { toast } from "sonner";

/** Pending memory badge + confirmation dialog (mounted top-right of input card, driven by /api/events memory snapshot).
 *
 *  Interaction model (multi-select + batch actions on selected items):
 *  - Per-card checkbox + select-all/deselect-all toggle at top
 *  - Three batch buttons (Global / Assistant / Discard, matching per-card order) act on selected items;
 *    disabled when selection is empty to prevent accidental bulk actions
 *  - Per-card buttons act on that item only
 *  - Any discard action (single or batch) requires confirmation dialog (irreversible)
 *  - Save-to-assistant is disabled with tooltip if source assistant was deleted
 *  - Processed items disappear via SSE snapshot; useEffect prunes stale IDs from selected */
export function MemoryBadge() {
  const { t } = useTranslation("message");
  const snapshot = useMemoryStore((s) => s.snapshot);
  const assistants = useSettingsStore((s) => s.settings?.assistants) ?? [];

  const [isOpen, setIsOpen] = useState(false);
  // null=idle; pendingId=processing single item; "batch"=batch in progress. Drives disabled + spinner.
  const [saving, setSaving] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Prune removed IDs from selected when pending list updates; return prev if size unchanged.
  
  React.useEffect(() => {
    if (!snapshot) return;
    const ids = new Set(snapshot.pending.map((p) => p.pendingId));
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (ids.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [snapshot?.pending]);

  if (!snapshot || snapshot.pendingCount === 0) return null;

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const allSelected = snapshot.pending.length > 0 && selected.size === snapshot.pending.length;
  const selectAll = () => setSelected(new Set(snapshot.pending.map((p) => p.pendingId)));
  const clearSelection = () => setSelected(new Set());

  const assistantExists = (assistantId: string) => assistants.some((a) => a.id === assistantId);

  // Single-item action: uses edited textarea content with fallback to original; confirms discard and prunes from selected.
  
  const handleSave = async (
    pendingId: string,
    action: "global" | "assistant" | "discard",
    content: string,
  ) => {
    if (action === "discard" && !(await confirmDialog({ title: t("memory.discard_confirm", { n: 1 }), danger: true }))) return;
    setSaving(pendingId);
    try {
      await api.post(`memory/pending/${encodeURIComponent(pendingId)}`, { action, content });
      toast.success(t("memory.save_success"));
      setSelected((prev) => {
        if (!prev.has(pendingId)) return prev;
        const next = new Set(prev);
        next.delete(pendingId);
        return next;
      });
    } catch (e) {
      console.error("[MemoryBadge] Save failed:", e);
      toast.error(t("memory.save_failed"));
    } finally {
      setSaving(null);
    }
  };

  // Batch action on selected items: confirms discard with count; closes dialog and clears selection on success.
  const handleBatchSave = async (action: "global" | "assistant" | "discard") => {
    if (selected.size === 0) return;
    if (action === "discard" && !(await confirmDialog({ title: t("memory.discard_confirm", { n: selected.size }), danger: true }))) return;
    setSaving("batch");
    try {
      const items = snapshot.pending
        .filter((p) => selected.has(p.pendingId))
        .map((p) => ({ pendingId: p.pendingId, action }));
      await api.post("memory/pending/batch", { items });
      toast.success(t("memory.batch_success"));
      setSelected(new Set());
      setIsOpen(false);
    } catch (e) {
      console.error("[MemoryBadge] Batch save failed:", e);
      toast.error(t("memory.batch_failed"));
    } finally {
      setSaving(null);
    }
  };

  // Batch button labels/states in Global / Assistant / Discard order; secondary variant distinguishes batch from single.
  
  const batchDisabled = selected.size === 0 || saving === "batch";
  const renderBatchButton = (
    action: "global" | "assistant" | "discard",
    Icon: typeof Globe,
    label: string,
    variant: "secondary" | "ghost",
  ) => (
    <Button
      variant={variant}
      size="sm"
      className="flex-1"
      disabled={batchDisabled}
      onClick={() => handleBatchSave(action)}
    >
      {saving === "batch" ? (
        <Loader2 className="h-4 w-4 mr-1 animate-spin" />
      ) : (
        <Icon className="h-4 w-4 mr-1" />
      )}
      {label}
    </Button>
  );

  return (
    <>
      <TooltipProvider>
        <Tooltip delayDuration={300}>
          <TooltipTrigger asChild>
            <Badge
              variant="default"
              className="h-6 cursor-pointer items-center gap-1 rounded-full px-2 text-xs font-medium hover:bg-primary/90 transition-colors"
              onClick={() => setIsOpen(true)}
            >
              <Brain className="h-3 w-3 shrink-0" />
              <span>{snapshot.pendingCount}</span>
              {/* Visual separator dot between label and bold count for notification pill styling. */}
              <span className="w-px h-3 bg-primary-foreground/30" />
              <span className="font-normal opacity-90 whitespace-nowrap">
                {t("memory.pending_inline")}
              </span>
            </Badge>
          </TooltipTrigger>
          <TooltipContent side="top" className="text-xs">
            {t("memory.pending_tooltip", { n: snapshot.pendingCount })}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>

      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("memory.pending_title")}</DialogTitle>
            <DialogDescription>
              {t("memory.pending_subtitle", { n: snapshot.pendingCount })}
            </DialogDescription>
          </DialogHeader>

          {/* Batch action bar: distinct surface above individual cards with live selection count
              and Global / Assistant / Discard button order. */}
          <div className="rounded-lg border bg-muted/30 p-3 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="text-xs font-medium text-muted-foreground">
                {t("memory.batch_label")}
                <span className="ml-1.5 text-primary">
                  ({selected.size}/{snapshot.pending.length})
                </span>
              </div>
              <Button
                variant="link"
                size="sm"
                className="h-auto px-1 py-0 text-xs"
                onClick={allSelected ? clearSelection : selectAll}
                disabled={snapshot.pending.length === 0}
              >
                {allSelected ? t("memory.clear_selection") : t("memory.select_all")}
              </Button>
            </div>
            <div className="flex gap-2">
              {renderBatchButton("global", Globe, t("memory.save_global"), "secondary")}
              {renderBatchButton("assistant", Bot, t("memory.save_assistant"), "secondary")}
              {renderBatchButton("discard", X, t("memory.discard"), "ghost")}
            </div>
          </div>

          <div className="max-h-[55vh] overflow-y-auto space-y-3">
            {snapshot.pending.map((entry) => {
              const isSelected = selected.has(entry.pendingId);
              const assistantGone = !assistantExists(entry.assistantId);
              return (
                <div
                  key={entry.pendingId}
                  className={cn(
                    "rounded-lg border p-3 space-y-2 transition-colors",
                    isSelected ? "border-primary bg-primary/5" : "border-border",
                  )}
                >
                  <div className="flex items-start gap-2">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={isSelected}
                      onClick={() => toggle(entry.pendingId)}
                      className={cn(
                        "mt-0.5 size-4 shrink-0 cursor-pointer rounded-[4px] border flex items-center justify-center transition-colors",
                        isSelected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-input hover:border-primary/50",
                      )}
                    >
                      {isSelected && <Check className="size-3" strokeWidth={3} />}
                    </button>
                    <div className="flex-1 min-w-0 space-y-0.5">
                      <div className="text-xs text-muted-foreground">
                        {entry.assistantName} · {new Date(entry.proposedAt).toLocaleString()}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {t("memory.from_conversation")}:{" "}
                        {entry.conversationTitle || t("memory.untitled_conversation")}
                      </div>
                    </div>
                  </div>
                  <Textarea
                    defaultValue={entry.content}
                    rows={3}
                    className="w-full text-sm resize-none"
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="default"
                      className="flex-1"
                      disabled={saving === entry.pendingId}
                      onClick={(e) => {
                        const textarea = e.currentTarget.parentElement?.parentElement?.querySelector("textarea");
                        handleSave(entry.pendingId, "global", textarea?.value || entry.content);
                      }}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <Globe className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.save_global")}
                    </Button>
                    <Button
                      size="sm"
                      variant="default"
                      className="flex-1"
                      disabled={saving === entry.pendingId || assistantGone}
                      title={assistantGone ? t("memory.save_assistant_disabled") : undefined}
                      onClick={(e) => {
                        const textarea = e.currentTarget.parentElement?.parentElement?.querySelector("textarea");
                        handleSave(entry.pendingId, "assistant", textarea?.value || entry.content);
                      }}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <Bot className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.save_assistant")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="flex-1"
                      disabled={saving === entry.pendingId}
                      onClick={() => handleSave(entry.pendingId, "discard", entry.content)}
                    >
                      {saving === entry.pendingId ? (
                        <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                      ) : (
                        <X className="h-3 w-3 mr-1" />
                      )}
                      {t("memory.discard")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
