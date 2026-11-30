import * as React from "react";
import { useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Columns2,
  Folder,
  FolderOpen,
  FolderSearch,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  TriangleAlert,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { Input } from "~/components/ui/input";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "~/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import {
  CreateFolderWorkspaceDialog,
  WorkspaceTrustDialog,
} from "~/components/workspace/workspace-create-dialogs";
import { WorkspaceEditDialog } from "~/components/workspace/workspace-edit-dialog";
import api from "~/services/api";
import {
  CHAT_CONTAINER,
  MAX_PANES,
  useContainerTabsStore,
  type ContainerKey,
} from "~/stores/container-tabs-store";
import { useTabDragStore } from "~/stores/tab-drag-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import type { WorkspaceDto } from "~/types";

// Top-level container tab bar (browser-style tabs):
// Active tab connects seamlessly with the panel below; inactive tabs are canvas hover pills.
// Supports middle-click/close, drag-reorder, Ctrl+Tab cycling, and horizontal overflow scroll.
// Partition model: each group column has its own tab bar; ghost tabs (open containers not in
// any group) appear at the end of the globally focused group bar.

// Inverted corner radius (13px) connecting the active tab to the panel below via radial-gradient.
const TAB_CORNER_R = 13;

// First tab left inset so the left inverted corner sits on the flat top edge of the panel
// (past its 16px rounded corner). Outer row has px-1 (4px), so 26 - 4 = 22px.
const FIRST_TAB_INSET = 22;

/** Activate a container and navigate to its last active conversation (or home). */
function navigateToContainer(key: ContainerKey, navigate: (to: string) => void) {
  const store = useContainerTabsStore.getState();
  store.activateContainer(key);
  // Container last conversation = active conversation of its focused pane.
  const panes = store.panes[key] ?? [];
  const focused = Math.max(0, Math.min(store.focusedPane[key] ?? 0, panes.length - 1));
  const conversationId = panes[focused]?.active ?? null;
  navigate(conversationId ? `/c/${conversationId}` : "/");
}

/** Return route/conversation selection to the globally focused column after moving a container. */
function navigateToActiveContainer(navigate: (to: string) => void) {
  const store = useContainerTabsStore.getState();
  const key = store.activeTab;
  const panes = store.panes[key] ?? [];
  const focused = Math.max(0, Math.min(store.focusedPane[key] ?? 0, panes.length - 1));
  const conversationId = panes[focused]?.active ?? null;
  navigate(conversationId ? `/c/${conversationId}` : "/");
}

export function ContainerTabBar({
  group,
  groupIndex,
  ghostTabs = [],
  headerTrailing = null,
}: {
  /** Tabs belonging to this group. */
  group: ContainerKey[];
  /** Index of this group in `groups` (used for drag merge/split). */
  groupIndex: number;
  /** Ghost tabs appended to this group (open containers not in any group; click activates in this group). */
  ghostTabs?: ContainerKey[];
  /** Trailing action slot ("New" button for the globally focused group, null otherwise). */
  headerTrailing?: React.ReactNode;
}) {
  const { t } = useTranslation("page");
  const navigate = useNavigate();
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const loaded = useWorkspaceStore((state) => state.loaded);
  const refresh = useWorkspaceStore((state) => state.refresh);
  const openTabsCount = useContainerTabsStore((state) => state.openTabs.length);
  const activeTab = useContainerTabsStore((state) => state.activeTab);
  const groupsCount = useContainerTabsStore((state) => state.groups.length);
  const [dragKey, setDragKey] = React.useState<ContainerKey | null>(null);
  const [folderDialogOpen, setFolderDialogOpen] = React.useState(false);
  // Trust gate target and decline behavior: creation flow deletes on decline; reopen only closes gate.
  const [trustTarget, setTrustTarget] = React.useState<{ workspace: WorkspaceDto; fromCreate: boolean } | null>(null);
  // Workspace rename dialog target and draft input (submits PATCH workspaces/:id).
  const [renameTarget, setRenameTarget] = React.useState<WorkspaceDto | null>(null);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // Clean up tabs pointing to deleted workspaces; store handles activeTab fallback.
  React.useEffect(() => {
    if (!loaded) return;
    useContainerTabsStore
      .getState()
      .pruneWorkspaces(new Set(workspaces.map((workspace) => workspace.id)));
  }, [loaded, workspaces]);

  // Cycle containers with Ctrl+Tab / Ctrl+Shift+Tab.
  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.key !== "Tab") return;
      event.preventDefault();
      const { openTabs: tabs, activeTab: active } = useContainerTabsStore.getState();
      if (tabs.length < 2) return;
      const index = tabs.indexOf(active);
      const next = tabs[(index + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length]!;
      navigateToContainer(next, navigate);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [navigate]);

  const workspaceById = React.useMemo(
    () => new Map(workspaces.map((workspace) => [workspace.id, workspace])),
    [workspaces],
  );
  const closeTab = React.useCallback(
    (key: ContainerKey) => {
      const store = useContainerTabsStore.getState();
      const wasActive = store.activeTab === key;
      store.closeContainer(key);
      if (wasActive) navigateToContainer(useContainerTabsStore.getState().activeTab, navigate);
    },
    [navigate],
  );

  // Context menu batch close: navigate to new activeTab after store update.
  const closeTabsBatch = React.useCallback(
    (scope: "others" | "right" | "all", anchor: ContainerKey) => {
      useContainerTabsStore.getState().closeContainersBatch(scope, anchor);
      navigateToContainer(useContainerTabsStore.getState().activeTab, navigate);
    },
    [navigate],
  );

  // Split a container into a new group to the left/right of this group.
  const splitContainerBeside = React.useCallback(
    (key: ContainerKey, side: "left" | "right") => {
      const store = useContainerTabsStore.getState();
      if (group.includes(key)) return;
      const anchor = group.includes(activeTab) ? activeTab : group[0]!;
      if (!store.splitContainerBeside(key, anchor, side)) {
        toast.error(t("workspace.tabs.split_full", { max: MAX_PANES }));
        return;
      }
      navigateToContainer(key, navigate);
    },
    [group, activeTab, navigate, t],
  );

  // Unsplit: detach container back to ghost state (keeps tab open and preserves pane state).
  const unsplitContainerTab = React.useCallback(
    (key: ContainerKey) => {
      if (useContainerTabsStore.getState().unsplitContainer(key)) {
        navigateToActiveContainer(navigate);
      }
    },
    [navigate],
  );

  // Reveal in file explorer: empty path targets the workspace root directory.
  const revealWorkspace = React.useCallback(
    (workspace: WorkspaceDto) => {
      void api
        .post(`workspaces/${workspace.id}/files/reveal`, { path: "" })
        .catch((err: unknown) => {
          toast.error(err instanceof Error ? err.message : t("workspace.menu.reveal_failed"));
        });
    },
    [t],
  );

  const openEditDialog = React.useCallback((workspace: WorkspaceDto) => {
    setRenameTarget(workspace);
  }, []);


  // Trust gate before activating an untrusted folder workspace; declining closes gate without deleting.
  const activateGuarded = React.useCallback(
    (key: ContainerKey) => {
      const workspace =
        key === CHAT_CONTAINER ? null : useWorkspaceStore.getState().workspaces.find((item) => item.id === key);
      if (workspace && workspace.type === "folder" && workspace.trustedAt == null) {
        setTrustTarget({ workspace, fromCreate: false });
        return;
      }
      navigateToContainer(key, navigate);
    },
    [navigate],
  );

  // Compute tab width between 58px and 172px via container query (cqw), reserving 64px for "+" and margins.
  // Ghost tabs are excluded from the width budget.
  const tabWidthCalc = `clamp(58px, calc((100cqw - ${64 + FIRST_TAB_INSET + Math.max(0, group.length - 1) * 3}px) / ${Math.max(1, group.length)}), 172px)`;

  // Tab styling depends only on `active`: connected surface for focused tab, canvas hover for all others.
  const renderTab = (key: ContainerKey, opts: { indexInRow: number }) => (
    <ContainerTab
      key={key}
      containerKey={key}
      workspace={key === CHAT_CONTAINER ? null : (workspaceById.get(key) ?? null)}
      width={tabWidthCalc}
      active={key === activeTab}
      closable={openTabsCount > 1}
      hasOthers={openTabsCount > 1}
      hasRight={opts.indexInRow < group.length + ghostTabs.length - 1}
      splitable={!group.includes(key)}
      unsplitable={groupsCount > 1 && group.includes(key)}
      dragging={dragKey === key}
      onActivate={() => activateGuarded(key)}
      onClose={() => closeTab(key)}
      onCloseOthers={() => closeTabsBatch("others", key)}
      onCloseRight={() => closeTabsBatch("right", key)}
      onCloseAll={() => closeTabsBatch("all", key)}
      onSplitRight={() => splitContainerBeside(key, "right")}
      onSplitLeft={() => splitContainerBeside(key, "left")}
      onUnsplit={() => unsplitContainerTab(key)}
      onEdit={
        key === CHAT_CONTAINER
          ? undefined
          : () => {
              const workspace = workspaceById.get(key);
              if (workspace) openEditDialog(workspace);
            }
      }
      onReveal={
        key === CHAT_CONTAINER
          ? undefined
          : () => {
              const workspace = workspaceById.get(key);
              if (workspace) revealWorkspace(workspace);
            }
      }
      onDragStart={() => {
        setDragKey(key);
        // Store drag payload in memory (dataTransfer is unreadable during dragover).
        useTabDragStore.getState().setDragging({ kind: "container", container: key });
      }}
      onDragEnd={() => {
        setDragKey(null);
        useTabDragStore.getState().setDragging(null);
      }}
      onDragOverTab={(event) => {
        // Hovering a tab reorders within group or inserts across groups; stop propagation.
        if (!dragKey || dragKey === key) return;
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const side = event.clientX < rect.left + rect.width / 2 ? "left" : "right";
        useContainerTabsStore.getState().moveContainerBeside(dragKey, key, side);
      }}
    />
  );

  return (
    <div
      className="flex h-full min-w-0 flex-1 items-end gap-[3px]"
      style={{ containerType: "inline-size" }}
    >
      {/* Offset first tab by FIRST_TAB_INSET so active left corner aligns with flat panel edge */}
      <div
        className="flex h-full min-w-0 items-end gap-[3px] overflow-x-auto [scrollbar-width:none]"
        style={{ paddingLeft: FIRST_TAB_INSET }}
        onDragOver={(event) => {
          // Dropping on empty tab bar space appends to this group and focuses it.
          const dragging = useTabDragStore.getState().dragging;
          if (dragging?.kind === "container" && !group.includes(dragging.container)) {
            event.preventDefault();
          }
        }}
        onDrop={(event) => {
          const dragging = useTabDragStore.getState().dragging;
          if (dragging?.kind !== "container" || group.includes(dragging.container)) return;
          event.preventDefault();
          useTabDragStore.getState().setDragging(null);
          setDragKey(null);
          const store = useContainerTabsStore.getState();
          // Merge into end of this group (from another group or ghost state).
          if (store.moveContainerToGroup(dragging.container, groupIndex)) {
            navigateToActiveContainer(navigate);
          }
        }}
      >
        {group.map((key, index) => renderTab(key, { indexInRow: index }))}
        {/* Ghost tabs: open containers not in any group, shown at the end of the globally focused group */}
        {ghostTabs.map((key, index) => renderTab(key, { indexInRow: group.length + index }))}
      </div>

      {headerTrailing}

      <WorkspaceEditDialog
        workspace={renameTarget}
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null);
        }}
      />

      <CreateFolderWorkspaceDialog
        open={folderDialogOpen}
        onOpenChange={setFolderDialogOpen}
        onCreated={(workspace) => setTrustTarget({ workspace, fromCreate: true })}
      />
      <WorkspaceTrustDialog
        workspace={trustTarget?.workspace ?? null}
        onOpenChange={(open) => {
          if (!open) setTrustTarget(null);
        }}
        onDeclinedDelete={trustTarget?.fromCreate ?? false}
        onTrusted={(workspace) => {
          useContainerTabsStore.getState().openContainer(workspace.id);
          navigateToContainer(workspace.id, navigate);
        }}
      />
    </div>
  );
}

function ContainerTab({
  containerKey,
  workspace,
  width,
  active,
  closable,
  hasOthers,
  hasRight,
  splitable,
  unsplitable,
  dragging,
  onActivate,
  onClose,
  onCloseOthers,
  onCloseRight,
  onCloseAll,
  onSplitLeft,
  onSplitRight,
  onUnsplit,
  onEdit,
  onReveal,
  onDragStart,
  onDragEnd,
  onDragOverTab,
}: {
  containerKey: ContainerKey;
  workspace: WorkspaceDto | null;
  width: string;
  /** Focused tab of this group (connects to panel). */
  active: boolean;
  closable: boolean;
  hasOthers: boolean;
  hasRight: boolean;
  /** Can split left/right (not in this group, including ghosts). */
  splitable: boolean;
  /** Can unsplit (currently split and a member of this group). */
  unsplitable: boolean;
  dragging: boolean;
  onActivate: () => void;
  onClose: () => void;
  onCloseOthers: () => void;
  onCloseRight: () => void;
  onCloseAll: () => void;
  onSplitLeft: () => void;
  onSplitRight: () => void;
  onUnsplit: () => void;
  onEdit?: () => void;
  onReveal?: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverTab: (event: React.DragEvent<HTMLElement>) => void;
}) {
  const { t } = useTranslation("page");
  const isChat = containerKey === CHAT_CONTAINER;
  const label = isChat
    ? t("workspace.tabs.chat")
    : (workspace?.name ?? t("workspace.tabs.missing"));
  const Icon = isChat ? MessageSquare : workspace?.type === "folder" ? FolderOpen : Folder;
  // 28px tab: active tab connects to surface-200 panel below via 3px bottom bridge and 13px radial-gradient
  // inverted corners on both sides; inactive tabs use transparent canvas hover.
  const cornerClip = active ? "inset(-2px -15px -2px -15px)" : undefined;
  return (
    <ContextMenu>
      <Tooltip delayDuration={800}>
        <TooltipTrigger asChild>
          <ContextMenuTrigger asChild>
    <button
      type="button"
      draggable
      ref={(node) => {
        // Scroll active tab into view when tab bar overflows horizontally
        if (node && active) node.scrollIntoView({ inline: "nearest", block: "nearest" });
      }}
      onClick={onActivate}
      onAuxClick={(event) => {
        if (event.button === 1 && closable) onClose();
      }}
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = "move";
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={(event) => {
        onDragOverTab(event);
      }}
      className={cn("relative shrink-0 select-none pb-[3px]", dragging && "opacity-60")}
      style={{
        width,
        ...(active
          ? {
              filter: "drop-shadow(rgba(0, 0, 0, 0.08) 0px 0px 0.5px)",
              clipPath: cornerClip,
            }
          : undefined),
      }}
    >
      <div
        className={cn(
          "group relative flex h-7 w-full items-center gap-1.5 pl-2.5 pr-1.5 text-compact font-medium transition-colors duration-150",
          active
            ? "rounded-t-[10px] bg-[var(--ds-surface-200)] text-[var(--ds-text-primary)]"
            : "rounded-[10px] text-[var(--ds-text-secondary)] hover:bg-[var(--ds-on-surface)]",
        )}
      >
        <Icon className="size-4 shrink-0" strokeWidth={1.75} />
        <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        {closable ? (
          <span
            role="button"
            aria-label={t("workspace.tabs.close")}
            onClick={(event) => {
              event.stopPropagation();
              onClose();
            }}
            className="flex h-5 w-0 shrink-0 items-center justify-center overflow-hidden rounded-full opacity-0 transition-all duration-150 group-hover:ml-0.5 group-hover:w-5 group-hover:opacity-100 hover:bg-[var(--ds-on-surface)]"
          >
            <X className="size-3.5" strokeWidth={1.75} />
          </span>
        ) : null}
        {active ? (
          <span
            className="pointer-events-none absolute inset-0 rounded-t-[10px]"
            style={{ boxShadow: "inset 0 0.5px 0 0 rgba(255, 255, 255, 0.2)" }}
          />
        ) : null}
      </div>
      {active ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center">
          <div className="h-[3px] flex-1 bg-[var(--ds-surface-200)]" />
          <div
            className="absolute"
            style={{
              left: -TAB_CORNER_R,
              bottom: -2,
              width: TAB_CORNER_R,
              height: TAB_CORNER_R + 2,
              background: `radial-gradient(circle ${TAB_CORNER_R}px at 0 0, transparent ${TAB_CORNER_R - 0.5}px, var(--ds-surface-200) ${TAB_CORNER_R}px)`,
            }}
          />
          <div
            className="absolute"
            style={{
              right: -TAB_CORNER_R,
              bottom: -2,
              width: TAB_CORNER_R,
              height: TAB_CORNER_R + 2,
              background: `radial-gradient(circle ${TAB_CORNER_R}px at 100% 0, transparent ${TAB_CORNER_R - 0.5}px, var(--ds-surface-200) ${TAB_CORNER_R}px)`,
            }}
          />
        </div>
      ) : null}
    </button>
          </ContextMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="start" className="max-w-[380px]">
          <div className="font-medium">{label}</div>
          {workspace ? (
            <div className="mt-0.5 font-normal break-all text-[var(--ds-text-secondary)]">
              {workspace.root}
            </div>
          ) : null}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent className="min-w-44">
        {workspace && onEdit ? (
          <>
            <ContextMenuItem onSelect={onEdit}>
              <Pencil className="size-4" strokeWidth={1.75} />
              {t("workspace.menu.rename")}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        ) : null}
        {/* Accessible context-menu equivalents for drag split/unsplit */}
        {unsplitable ? (
          <ContextMenuItem onSelect={onUnsplit}>
            <Columns2 className="size-4" strokeWidth={1.75} />
            {t("workspace.tabs.ctx_unsplit")}
          </ContextMenuItem>
        ) : (
          <>
            <ContextMenuItem disabled={!splitable} onSelect={onSplitLeft}>
              <PanelLeft className="size-4" strokeWidth={1.75} />
              {t("workspace.tabs.ctx_split_left")}
            </ContextMenuItem>
            <ContextMenuItem disabled={!splitable} onSelect={onSplitRight}>
              <PanelRight className="size-4" strokeWidth={1.75} />
              {t("workspace.tabs.ctx_split_right")}
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!closable} onSelect={onClose}>
          {t("workspace.tabs.ctx_close")}
        </ContextMenuItem>
        <ContextMenuItem disabled={!hasOthers} onSelect={onCloseOthers}>
          {t("workspace.tabs.ctx_close_others")}
        </ContextMenuItem>
        <ContextMenuItem disabled={!hasRight} onSelect={onCloseRight}>
          {t("workspace.tabs.ctx_close_right")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={onCloseAll}>{t("workspace.tabs.ctx_close_all")}</ContextMenuItem>
        {workspace && onReveal ? (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onReveal}>
              <FolderOpen className="size-4" strokeWidth={1.75} />
              {t("workspace.menu.reveal")}
            </ContextMenuItem>
          </>
        ) : null}
      </ContextMenuContent>
    </ContextMenu>
  );
}
