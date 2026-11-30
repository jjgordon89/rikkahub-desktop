import * as React from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import { Pencil, Plus, X } from "lucide-react";
import { toast } from "sonner";

import { Button } from "~/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "~/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { useContainerTabsStore, type ContainerKey } from "~/stores/container-tabs-store";
import { useConversationStore } from "~/stores/conversation-store";
import { useTabDragStore } from "~/stores/tab-drag-store";
import type { ConversationListDto } from "~/types";

// Secondary conversation tab strip along the top edge of the content panel.
// Active tab uses a pill style; "+" opens a new chat in this pane; `trailing` holds row-end actions.
// State lives in container-tabs-store with /c/:id as the source of truth.
// Supports a 5-item context menu (rename/close/close others/close right/close all) and custom hover tooltips.
// Container ownership is passed explicitly via props so unfocused split panes address themselves accurately.

const EMPTY_TABS: string[] = [];

/** Pending approval indicator dot on a tab (amber pulse when a tool awaits user approval).
    Isolated component with a narrow selector so other conversations' engine-status frames do not re-render it. */
function TabApprovalDot({ conversationId }: { conversationId: string }) {
  const { t } = useTranslation();
  const awaiting = useConversationStore(
    (state) => state.engineStatus[conversationId]?.phase === "awaiting_approval",
  );
  if (!awaiting) return null;
  return (
    <span
      className="inline-block size-2 shrink-0 animate-pulse rounded-full bg-warning"
      aria-label={t("conversation_sidebar.awaiting_approval")}
      title={t("conversation_sidebar.awaiting_approval")}
    />
  );
}

/** Hover tooltip content: full title + cumulative prompt cache hit rate across loaded messages
    (excluding locally estimated usage; hidden if provider reports no cache data). Mounts only when open. */
function TabTooltipBody({ conversationId, title }: { conversationId: string; title: string }) {
  const { t } = useTranslation("page");
  const hitRate = useConversationStore((state) => {
    const nodes = state.entries[conversationId]?.detail?.messages;
    if (!nodes) return null;
    let promptTotal = 0;
    let cachedTotal = 0;
    for (const node of nodes) {
      const msg = node.messages[node.selectIndex] ?? node.messages[0];
      const usage = msg?.usage as Record<string, unknown> | null | undefined;
      if (!usage || typeof usage !== "object") continue;
      if (usage.estimated === true) continue;
      promptTotal += Number(usage.promptTokens ?? 0) || 0;
      cachedTotal += Number(usage.cachedTokens ?? 0) || 0;
    }
    if (promptTotal <= 0 || cachedTotal <= 0) return null;
    return Math.min(100, (cachedTotal / promptTotal) * 100).toFixed(2);
  });
  return (
    <>
      <div className="font-medium">{title}</div>
      {hitRate !== null ? (
        <div className="mt-0.5 font-normal text-[var(--ds-text-secondary)]">
          {t("workspace.tabs.cache_hit_rate", { rate: hitRate })}
        </div>
      ) : null}
    </>
  );
}

export function ConversationTabStrip({
  container,
  conversations,
  paneIndex,
  focused,
  trailing,
  onRename,
}: {
  /** Container owning this tab strip (multiple containers may be visible in split view). */
  container: ContainerKey;
  conversations: ConversationListDto[];
  /** Pane index of this tab strip within its container. */
  paneIndex: number;
  /** Whether this pane is currently focused (route and sidebar follow it). */
  focused: boolean;
  trailing?: React.ReactNode;
  /** Rename conversation handler (context menu), injected by the route layer. */
  onRename?: (conversationId: string, title: string) => Promise<void>;
}) {
  const { t } = useTranslation("page");
  const navigate = useNavigate();
  const tabs = useContainerTabsStore(
    (state) => state.panes[container]?.[paneIndex]?.tabs ?? EMPTY_TABS,
  );
  const activeConversation = useContainerTabsStore(
    (state) => state.panes[container]?.[paneIndex]?.active ?? null,
  );

  const [renameTarget, setRenameTarget] = React.useState<string | null>(null);
  const [renameValue, setRenameValue] = React.useState("");
  const [renameSaving, setRenameSaving] = React.useState(false);

  const titleById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const item of conversations) map.set(item.id, item.title);
    return map;
  }, [conversations]);

  const handleClose = (conversationId: string) => {
    const next = useContainerTabsStore.getState().closeConversation(container, conversationId);
    if (next !== undefined) navigate(next ? `/c/${next}` : "/");
  };

  const handleCloseBatch = (scope: "others" | "right" | "all", anchor: string) => {
    const next = useContainerTabsStore
      .getState()
      .closeConversationsBatch(container, scope, anchor);
    if (next !== undefined) navigate(next ? `/c/${next}` : "/");
  };

  const submitRename = async () => {
    if (!renameTarget || !onRename) return;
    const title = renameValue.trim();
    if (!title) {
      setRenameTarget(null);
      return;
    }
    setRenameSaving(true);
    try {
      await onRename(renameTarget, title);
      setRenameTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("workspace.tabs.rename_failed"));
    } finally {
      setRenameSaving(false);
    }
  };

  // No tabs = new-chat state for this pane: omit the strip to keep the initial view clean.
  if (tabs.length === 0) return null;

  return (
    <div
      className="flex h-9 shrink-0 items-center gap-1 px-2"
      onDragOver={(event) => {
        // Only accept tabs from the same container; cross-container drops would change ownership.
        const dragging = useTabDragStore.getState().dragging;
        if (dragging?.kind === "conversation" && dragging.container === container) {
          event.preventDefault();
        }
      }}
      onDrop={(event) => {
        const dragging = useTabDragStore.getState().dragging;
        if (dragging?.kind !== "conversation" || dragging.container !== container) return;
        event.preventDefault();
        useTabDragStore.getState().setDragging(null);
        useContainerTabsStore
          .getState()
          .moveConversationToPane(container, dragging.conversationId, paneIndex);
        navigate(`/c/${dragging.conversationId}`);
      }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
      {tabs.map((conversationId, index) => {
        const active = conversationId === activeConversation;
        const title = titleById.get(conversationId)?.trim() || t("workspace.tabs.untitled");
        return (
          <ContextMenu key={conversationId}>
            <Tooltip delayDuration={800}>
              <TooltipTrigger asChild>
                <ContextMenuTrigger asChild>
                  <div
                    ref={(node) => {
                      // Scroll active tab into view (inline nearest is a no-op when already visible)
                      if (node && active) node.scrollIntoView({ inline: "nearest", block: "nearest" });
                    }}
                    // Yield to this element's own focus+navigate behavior so the parent's pane-focus
                    // capture handler does not flash the previous conversation on mousedown.
                    data-tab-nav="1"
                    className={cn(
                      "group relative flex h-[26px] min-w-14 shrink basis-44 cursor-pointer select-none items-center gap-1 rounded-lg px-2.5 text-compact transition-colors duration-150",
                      active
                        ? "bg-[var(--ds-on-surface)] font-medium text-[var(--ds-text-primary)] shadow-[inset_0_0_0_0.5px_var(--ds-divider)]"
                        : "text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)]",
                    )}
                    onClick={() => {
                      if (active && focused) return; // Already viewing it; avoid duplicate history entry
                      // Focus this pane first (idempotent): if the clicked tab matches the current route URL,
                      // navigate alone would be a no-op and wouldn't move focus.
                      useContainerTabsStore.getState().focusPane(container, paneIndex);
                      navigate(`/c/${conversationId}`);
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1) handleClose(conversationId);
                    }}
                    draggable
                    onDragStart={(event) => {
                      // Dragging a tab to a pane drop zone splits/moves it (payload stored in memory since dataTransfer is unreadable during dragover).
                      event.dataTransfer.effectAllowed = "move";
                      useTabDragStore
                        .getState()
                        .setDragging({ kind: "conversation", conversationId, container });
                    }}
                    onDragEnd={() => useTabDragStore.getState().setDragging(null)}
                  >
                    <span className="min-w-0 flex-1 truncate">{title}</span>
                    <TabApprovalDot conversationId={conversationId} />
                    <span
                      role="button"
                      aria-label={t("workspace.tabs.close")}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleClose(conversationId);
                      }}
                      className={cn(
                        "flex size-4 shrink-0 items-center justify-center rounded-sm transition-opacity duration-150 hover:bg-[var(--ds-on-surface-active)]",
                        active ? "opacity-60 hover:opacity-100" : "opacity-0 group-hover:opacity-60",
                      )}
                    >
                      <X className="size-3" strokeWidth={1.75} />
                    </span>
                  </div>
                </ContextMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="start" className="max-w-[380px]">
                <TabTooltipBody conversationId={conversationId} title={title} />
              </TooltipContent>
            </Tooltip>
            <ContextMenuContent className="min-w-44">
              {onRename ? (
                <>
                  <ContextMenuItem
                    onSelect={() => {
                      setRenameValue(titleById.get(conversationId) ?? "");
                      setRenameTarget(conversationId);
                    }}
                  >
                    <Pencil className="size-4" strokeWidth={1.75} />
                    {t("workspace.tabs.ctx_rename")}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                </>
              ) : null}
              <ContextMenuItem onSelect={() => handleClose(conversationId)}>
                {t("workspace.tabs.ctx_close")}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={tabs.length < 2}
                onSelect={() => handleCloseBatch("others", conversationId)}
              >
                {t("workspace.tabs.ctx_close_others")}
              </ContextMenuItem>
              <ContextMenuItem
                disabled={index >= tabs.length - 1}
                onSelect={() => handleCloseBatch("right", conversationId)}
              >
                {t("workspace.tabs.ctx_close_right")}
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => handleCloseBatch("all", conversationId)}>
                {t("workspace.tabs.ctx_close_all")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
      <button
        type="button"
        aria-label={t("workspace.tabs.new_conversation")}
        data-tab-nav="1"
        onClick={() => {
          // Focus this pane first so the new-chat state lands in the right pane.
          useContainerTabsStore.getState().focusPane(container, paneIndex);
          useContainerTabsStore.getState().clearActiveConversation(container);
          navigate("/");
        }}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-[var(--ds-icon)] transition-colors duration-150 hover:bg-[var(--ds-on-surface)] hover:text-foreground"
      >
        <Plus className="size-3.5" strokeWidth={1.75} />
      </button>
      </div>
      {trailing ? <div className="flex shrink-0 items-center">{trailing}</div> : null}

      {/* Rename conversation dialog */}
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("workspace.tabs.rename_title")}</DialogTitle>
          </DialogHeader>
          <Input
            value={renameValue}
            autoFocus
            placeholder={t("workspace.tabs.rename_placeholder")}
            onChange={(event) => setRenameValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submitRename();
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)}>
              {t("workspace.create.cancel")}
            </Button>
            <Button
              onClick={() => void submitRename()}
              disabled={renameSaving || !renameValue.trim()}
            >
              {t("workspace.menu.rename_confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
