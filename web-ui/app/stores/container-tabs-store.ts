import { create } from "zustand";

// ===== Two-level tab navigation state (Workspace M2-1; Round J pane splits; Round L partitioned primary splits) =====
// Level-1 tabs = containers (fixed key "chat" = chat mode; other keys = workspaceId);
// Level-2 tabs = open conversations per container, grouped into panes: each container has its own panes and active conversation.
// From Round L, level-1 splits mirror level-2 panes: the screen is split into groups (groups: ContainerKey[][]),
// each holding a full ordered list of level-1 tabs and its own focused tab (whichever group contains activeTab displays it),
// with its own level-1 tab bar and content area — just like each column in a level-2 split has its own conversation tab bar.
// Screen columns = sum of pane counts of each group's focused container; level-1 and level-2 share the same MAX_PANES limit.
// Pure frontend UI state persisted in localStorage — the server only cares about conversation.workspaceId ownership.
//
// Invariants:
// - openTabs is non-empty and unique = all group members + ghost tabs (not in any group); order = group order x in-group
//   order, with ghosts at the tail ordered by last activation. Screen order = tab order: highlighted tabs left-to-right
//   match the groups on screen, with no dual ordering.
// - groups is non-empty, each group is non-empty with unique members, members ⊆ openTabs; activeTab ∈ openTabs, and when in a group
//   must be a member of that group.
// - Total visible columns Σ|panes[c]| (c = each group's focused tab) <= MAX_PANES.
// - Panes per container: 1..MAX_PANES; a conversation appears at most once per container (deduped across panes);
//   an empty pane is only allowed when the container has 1 pane (closing the last tab in a multi-pane container collapses that pane).
// - focusedPane[c] ∈ [0, |panes[c]|).
// Close != delete: collapsing a container (or unsplit) preserves its level-2 state and restores it on reopen.

export const CHAT_CONTAINER = "chat";

/** Max visible columns (= sum of pane counts of each group's focused container): 2 columns for normal use, 3 for widescreen. */
export const MAX_PANES = 3;

export type ContainerKey = string;

export interface ConversationPane {
  tabs: string[];
  active: string | null;
}

/** A single column on screen: a pane of a container. Left-to-right order = group order x focused container's pane order. */
export interface PaneColumn {
  container: ContainerKey;
  /** Pane index within the container (not global column index) — all store methods address by per-container index. */
  paneIndex: number;
  pane: ConversationPane;
}

interface ContainerTabsState {
  openTabs: ContainerKey[];
  /** Level-1 tab lists per group (left-to-right; each non-empty and ordered). More than 1 group means split. */
  groups: ContainerKey[][];
  /** Globally focused container: /c/:id route, sidebar, and hotkeys follow it. When in a group = that group's focused tab;
      when not in any group (activated ghost) = takes over full screen while preserving group layout. */
  activeTab: ContainerKey;
  /** Container -> ordered panes array (left-to-right). Defaults to a single empty pane. */
  panes: Record<ContainerKey, ConversationPane[]>;
  /** Container -> focused pane index (route/sidebar/hotkeys follow the focused column). */
  focusedPane: Record<ContainerKey, number>;

  activateContainer: (key: ContainerKey) => void;
  /** Open and activate a container (if already open, just activate; if off-screen, take the focused group's slot). */
  openContainer: (key: ContainerKey) => void;
  /** Close a container tab. When closing the active container: if in a group, focus moves to right neighbor (or left);
      if the group becomes empty it is removed. If closing an exclusive ghost, falls back to group focuses, other ghosts,
      then chat mode. */
  closeContainer: (key: ContainerKey) => void;
  /** Batch-close container tabs (context menu): others = keep only anchor; right = close tabs to the right of anchor
      (same group first, then across groups/ghosts); all = close all (fall back to chat mode). */
  closeContainersBatch: (scope: "others" | "right" | "all", anchor: ContainerKey) => void;

  /** Open and activate a conversation tab in a container (opens/focuses the container as needed). If already open in another
      pane, focuses that pane. The route is authoritative; called synchronously by routing. */
  openConversation: (container: ContainerKey, conversationId: string) => void;
  /** Reset the focused pane to the "new chat" state without closing open tabs. */
  clearActiveConversation: (container: ContainerKey) => void;
  /** Focus a specific pane of a container (also activates the container). Returns that pane's active conversation for navigation. */
  focusPane: (container: ContainerKey, index: number) => string | null;
  /** Close a conversation tab (locates its pane automatically; collapses the pane if it was the last tab in a multi-pane container).
      Returns the conversation that should become active in the focused column (undefined = unaffected, no navigation needed). */
  closeConversation: (container: ContainerKey, conversationId: string) => string | null | undefined;
  /** Batch-close conversation tabs (context menu, scoped to anchor's pane). Return semantics match closeConversation. */
  closeConversationsBatch: (container: ContainerKey, scope: "others" | "right" | "all", anchor: string) => string | null | undefined;
  /** Round J split: tear a conversation tab out into a new pane at toIndex and focus it.
      Rejected if it's the only tab in its source pane or if visible columns are at MAX_PANES. Returns success. */
  splitConversation: (container: ContainerKey, conversationId: string, toIndex: number) => boolean;
  /** Round J cross-pane move: move a conversation tab to the end of an existing pane and focus it; collapses empty source pane. */
  moveConversationToPane: (container: ContainerKey, conversationId: string, toPane: number) => void;

  /** Level-1 split: split a container into a new group left/right of anchor's group (carrying its conversation tabs).
      Isomorphic to level-2 splitConversation: removes target from its old group (removing empty group) into a new group;
      rejected if over column limit, not open, or anchor not on screen. */
  splitContainerBeside: (key: ContainerKey, anchor: ContainerKey, side: "left" | "right") => boolean;
  /** Move a container to the end of an existing group and activate it (if already in that group, moves to end);
      removes empty source group; ghosts join the target group directly. No-op if key is not open. */
  moveContainerToGroup: (key: ContainerKey, toGroupIndex: number) => boolean;
  /** Move a container left/right of anchor: same group = reorder; cross-group = move into anchor's group at that position
      (removing empty source group). Dropping on self in the same group is a no-op returning true. */
  moveContainerBeside: (key: ContainerKey, anchor: ContainerKey, side: "left" | "right") => boolean;
  /** Unsplit: remove container from its group into ghost state (tab stays open, level-2 state preserved); removes empty group
      with the same focus handoff as closeContainer. No-op if not in a group or if it's the only group. */
  unsplitContainer: (key: ContainerKey) => boolean;
  /** Whether the split layout can fit this container (used for drag drop-zone highlighting; same check as splitContainerBeside). */
  canSplitContainer: (key: ContainerKey) => boolean;

  /** Remove a deleted conversation from all panes in all containers. */
  forgetConversation: (conversationId: string) => void;
  /** Clean up container tab and level-2 state after a workspace is deleted. */
  pruneWorkspaces: (validWorkspaceIds: ReadonlySet<string>) => void;
}

const STORAGE_KEY = "rikkahub.container-tabs.v2";

interface PersistedShape {
  openTabs: ContainerKey[];
  groups: ContainerKey[][];
  activeTab: ContainerKey;
  panes: Record<ContainerKey, ConversationPane[]>;
  focusedPane: Record<ContainerKey, number>;
}

const emptyPane = (): ConversationPane => ({ tabs: [], active: null });

/** Fallback pane for flattenColumns when a container has no panes yet. Read-only. */
const FALLBACK_PANES: readonly ConversationPane[] = [emptyPane()];

/** Flatten "groups x focused container's panes" into screen columns (single source of truth for rendering and column counting).
    Whichever group contains activeTab uses it as focus; when activeTab is an exclusive ghost, it is not flattened here. */
export function flattenColumns(
  groups: readonly ContainerKey[][],
  panes: Readonly<Record<ContainerKey, ConversationPane[]>>,
  activeTab: ContainerKey,
): PaneColumn[] {
  const columns: PaneColumn[] = [];
  for (const group of groups) {
    const focus = group.includes(activeTab) ? activeTab : group[0];
    if (focus === undefined) continue;
    const list = panes[focus];
    const effective = list && list.length > 0 ? list : FALLBACK_PANES;
    effective.forEach((pane, paneIndex) => columns.push({ container: focus, paneIndex, pane }));
  }
  return columns;
}

/** Another member of the same group (any) — splitting a container out of its group needs a sibling as anchor:
    on-screen columns belong to each group's focused container, so dragging the focused tab hovers its own column,
    which `splitContainerBeside`'s `key === anchor` guard blocks. Returns null if solo in its group. */
export function groupSiblingOf(
  groups: readonly ContainerKey[][],
  key: ContainerKey,
): ContainerKey | null {
  const group = groups.find((item) => item.includes(key));
  return group?.find((member) => member !== key) ?? null;
}

/** Read container panes (defaults to a single empty pane). Read-only; copy before mutating. */
function panesOf(state: Pick<ContainerTabsState, "panes">, container: ContainerKey): ConversationPane[] {
  const panes = state.panes[container];
  return panes && panes.length > 0 ? panes : [emptyPane()];
}

/** Number of screen columns occupied by a container (= its pane count; default counts as 1). */
function columnsOf(state: Pick<ContainerTabsState, "panes">, container: ContainerKey): number {
  return Math.max(1, state.panes[container]?.length ?? 1);
}

/** Focused tab of each group (activeTab for its group, first tab for other groups). */
function groupFocusKeys(
  groups: readonly ContainerKey[][],
  activeTab: ContainerKey,
): ContainerKey[] {
  return groups.map((group) => (group.includes(activeTab) ? activeTab : group[0]!));
}

/** Total columns occupied by splits (single source of truth for MAX_PANES). */
function visibleColumns(
  state: Pick<ContainerTabsState, "panes">,
  groups: readonly ContainerKey[][],
  activeTab: ContainerKey,
): number {
  return groupFocusKeys(groups, activeTab).reduce((sum, key) => sum + columnsOf(state, key), 0);
}

/** openTabs order = group order x in-group order, with ghosts at the tail. Rebuilt on every change
    to maintain "screen order = tab order" as the single ordering source. */
function flattenOpenTabs(
  groups: readonly ContainerKey[][],
  ghosts: readonly ContainerKey[],
): ContainerKey[] {
  return [...groups.flat(), ...ghosts];
}

/** Remove key from all groups (dropping empty groups). Returns [newGroups, oldGroupIdx, oldInGroupIdx] (-1 if not in any group). */
function removeFromGroups(
  groups: readonly ContainerKey[][],
  key: ContainerKey,
): { groups: ContainerKey[][]; fromGroup: number; fromIndex: number } {
  let fromGroup = -1;
  let fromIndex = -1;
  const next: ContainerKey[][] = [];
  groups.forEach((group, gi) => {
    const idx = group.indexOf(key);
    if (idx < 0) {
      next.push([...group]);
      return;
    }
    fromGroup = gi;
    fromIndex = idx;
    const rest = group.filter((item) => item !== key);
    if (rest.length > 0) next.push(rest);
  });
  return { groups: next, fromGroup, fromIndex };
}

/** Make a container visible and focused. Isomorphic to level-2 "open conversation in focused pane":
    - Already in a group = just focus (becomes that group's focused tab);
    - Ghost (open but not in any group) = takes the focused group's slot (displaced container becomes ghost, stays open);
    - Not open yet = append to focused group (without kicking existing containers off screen). */
function ensureVisible(
  state: Pick<ContainerTabsState, "openTabs" | "groups" | "activeTab" | "panes">,
  key: ContainerKey,
): Pick<PersistedShape, "openTabs" | "groups" | "activeTab"> {
  const inGroup = state.groups.some((group) => group.includes(key));
  if (inGroup) return { openTabs: state.openTabs, groups: state.groups, activeTab: key };

  // Focused group = group containing activeTab (or rightmost group if activeTab is a ghost).
  const seatIndex = (() => {
    const own = state.groups.findIndex((group) => group.includes(state.activeTab));
    return own >= 0 ? own : state.groups.length - 1;
  })();

  if (state.openTabs.includes(key)) {
    // Activating a ghost: take the focused group's slot; displaced container becomes ghost (tab stays open, level-2 state preserved).
    const displaced = state.groups[seatIndex]?.filter((tab) => tab !== key) ?? [];
    const groups = state.groups.map((group, gi) => (gi === seatIndex ? [key] : [...group]));
    const openTabs = [
      ...state.openTabs.filter((tab) => tab !== key && !displaced.includes(tab)),
      ...displaced,
      key,
    ];
    return {
      openTabs,
      // Still over column limit after replacing (e.g. replaced 1-pane with multi-pane) -> fall back to exclusive display.
      groups: visibleColumns(state, groups, key) <= MAX_PANES ? groups : [[key]],
      activeTab: key,
    };
  }

  // New container: append to focused group without displacing existing slots.
  const groups = state.groups.map((group, gi) =>
    gi === seatIndex ? [...group, key] : [...group],
  );
  const openTabs = [...state.openTabs, key];
  return {
    openTabs,
    // Still over column limit after appending (e.g. multi-pane container) -> fall back to exclusive display.
    groups: visibleColumns(state, groups, key) <= MAX_PANES ? groups : [[key]],
    activeTab: key,
  };
}

function clampFocus(state: Pick<ContainerTabsState, "focusedPane">, container: ContainerKey, paneCount: number): number {
  const idx = state.focusedPane[container] ?? 0;
  return Math.max(0, Math.min(idx, paneCount - 1));
}

function sanitizePane(raw: unknown): ConversationPane | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<ConversationPane>;
  const tabs = Array.isArray(value.tabs)
    ? [...new Set(value.tabs.filter((id): id is string => typeof id === "string" && id.length > 0))]
    : [];
  const active = typeof value.active === "string" && tabs.includes(value.active) ? value.active : null;
  return { tabs, active };
}

/** Deserialize + self-heal from localStorage (including v1..v5 migrations). Exported for migration tests:
    existing users' tab layouts must upgrade losslessly. */
export function sanitizePersistedTabs(raw: unknown): PersistedShape | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const openTabs = Array.isArray(value.openTabs)
    ? [
        ...new Set(
          value.openTabs.filter((tab): tab is string => typeof tab === "string" && tab.length > 0),
        ),
      ]
    : [];
  if (openTabs.length === 0) return null;
  const activeTab =
    typeof value.activeTab === "string" && openTabs.includes(value.activeTab)
      ? value.activeTab
      : openTabs[0]!;

  const panes: Record<string, ConversationPane[]> = {};
  const focusedPane: Record<string, number> = {};

  if (value.panes && typeof value.panes === "object") {
    // v2+ shape (Round J): panes array stored directly.
    for (const [key, rawPanes] of Object.entries(value.panes as Record<string, unknown>)) {
      if (!Array.isArray(rawPanes)) continue;
      const seen = new Set<string>();
      const list: ConversationPane[] = [];
      for (const rawPane of rawPanes.slice(0, MAX_PANES)) {
        const pane = sanitizePane(rawPane);
        if (!pane) continue;
        // Dedup across panes: keep only the first occurrence of each conversation.
        const tabs = pane.tabs.filter((id) => (seen.has(id) ? false : (seen.add(id), true)));
        const active = pane.active !== null && tabs.includes(pane.active) ? pane.active : (tabs[0] ?? null);
        list.push({ tabs, active });
      }
      // Drop empty panes in multi-pane mode (invariant); fall back to a single empty pane if all empty.
      const nonEmpty = list.filter((pane) => pane.tabs.length > 0);
      panes[key] = nonEmpty.length > 0 ? nonEmpty : [list[0] ?? emptyPane()];
    }
    if (value.focusedPane && typeof value.focusedPane === "object") {
      for (const [key, idx] of Object.entries(value.focusedPane as Record<string, unknown>)) {
        if (typeof idx === "number" && Number.isInteger(idx)) {
          focusedPane[key] = Math.max(0, Math.min(idx, (panes[key]?.length ?? 1) - 1));
        }
      }
    }
  } else if (value.conversationTabs && typeof value.conversationTabs === "object") {
    // v1 migration: single tab list -> single pane.
    const activeConversation =
      value.activeConversation && typeof value.activeConversation === "object"
        ? (value.activeConversation as Record<string, unknown>)
        : {};
    for (const [key, ids] of Object.entries(value.conversationTabs as Record<string, unknown>)) {
      if (!Array.isArray(ids)) continue;
      const tabs = [...new Set(ids.filter((id): id is string => typeof id === "string"))];
      const rawActive = activeConversation[key];
      const active = typeof rawActive === "string" && tabs.includes(rawActive) ? rawActive : null;
      panes[key] = [{ tabs, active }];
    }
  }

  // v5+: groups is ContainerKey[][]; v3/v4 used a 1D array of focused containers (each a 1-container group),
  // v2 had no layout field = active container only. Normalize all into a list of groups, then align with openTabs.
  const rawGroups: unknown[][] = (() => {
    if (Array.isArray(value.groups)) {
      return value.groups.map((entry) => (Array.isArray(entry) ? entry : [entry]));
    }
    if (Array.isArray(value.layout)) return value.layout.map((entry) => [entry]);
    return [[activeTab]];
  })();
  const wanted = new Set(openTabs);
  const groups: ContainerKey[][] = [];
  const seen = new Set<ContainerKey>();
  for (const rawGroup of rawGroups) {
    const group: ContainerKey[] = [];
    for (const key of rawGroup) {
      if (typeof key !== "string" || !wanted.has(key) || seen.has(key)) continue;
      seen.add(key);
      group.push(key);
    }
    if (group.length > 0) groups.push(group);
  }
  // Enforce visible column limit on restore: legacy data may have a 3-pane container that exceeds MAX_PANES alongside another.
  const capped: ContainerKey[][] = [];
  let used = 0;
  for (const group of groups) {
    const focus = group.includes(activeTab) ? activeTab : group[0]!;
    const cost = Math.max(1, panes[focus]?.length ?? 1);
    if (capped.length > 0 && used + cost > MAX_PANES) continue;
    capped.push(group);
    used += cost;
  }
  const inGroups = new Set(capped.flat());
  const finalGroups: ContainerKey[][] =
    capped.length > 0 ? capped : [[inGroups.has(activeTab) ? activeTab : openTabs[0]!]];
  // Tabs pushed out of splits or never grouped remain open as ghosts; order = groups x in-group, ghosts at tail.
  const finalOpenTabs = flattenOpenTabs(
    finalGroups,
    openTabs.filter((tab) => !finalGroups.some((group) => group.includes(tab))),
  );

  return {
    openTabs: finalOpenTabs,
    groups: finalGroups,
    activeTab,
    panes,
    focusedPane,
  };
}

function loadPersisted(): PersistedShape {
  const fallback: PersistedShape = {
    openTabs: [CHAT_CONTAINER],
    groups: [[CHAT_CONTAINER]],
    activeTab: CHAT_CONTAINER,
    panes: {},
    focusedPane: {},
  };
  if (typeof localStorage === "undefined") return fallback;
  try {
    // Schema changed; clean up old storage keys.
    localStorage.removeItem("rikkahub.container-tabs.v1");
    return sanitizePersistedTabs(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "")) ?? fallback;
  } catch {
    return fallback;
  }
}

export const useContainerTabsStore = create<ContainerTabsState>((set, get) => ({
  ...loadPersisted(),

  activateContainer: (key) =>
    set((state) => {
      if (!state.openTabs.includes(key)) return state;
      if (state.activeTab === key) return state;
      return ensureVisible(state, key);
    }),

  openContainer: (key) => set((state) => ensureVisible(state, key)),

  closeContainer: (key) =>
    set((state) => {
      const index = state.openTabs.indexOf(key);
      if (index < 0) return state;
      const removal = removeFromGroups(state.groups, key);
      const ghosts = state.openTabs.filter(
        (tab) => tab !== key && !state.groups.some((group) => group.includes(tab)),
      );
      const openTabs = flattenOpenTabs(removal.groups, ghosts);
      if (openTabs.length === 0) {
        return {
          openTabs: [CHAT_CONTAINER],
          groups: [[CHAT_CONTAINER]],
          activeTab: CHAT_CONTAINER,
        };
      }
      // Focus handoff when closing the active container: right neighbor -> left neighbor -> next/prev group focus if empty;
      // when closing an exclusive ghost, try group focuses then remaining ghosts.
      const activeTab = (() => {
        if (state.activeTab !== key) return state.activeTab;
        if (removal.fromGroup >= 0) {
          const group = state.groups[removal.fromGroup]!;
          const right = group[removal.fromIndex + 1];
          if (right !== undefined) return right;
          const left = group[removal.fromIndex - 1];
          if (left !== undefined) return left;
          // Group is now empty: hand focus to next group (its first tab), or previous group if none.
          if (removal.groups.length < state.groups.length) {
            const next = removal.groups[Math.min(removal.fromGroup, removal.groups.length - 1)];
            if (next) return next[0]!;
          }
        } else {
          const focuses = groupFocusKeys(removal.groups, removal.groups[0]?.[0] ?? CHAT_CONTAINER);
          if (focuses.length > 0) return focuses[focuses.length - 1]!;
          if (ghosts.length > 0) return ghosts[ghosts.length - 1]!;
        }
        return CHAT_CONTAINER;
      })();
      return { openTabs, groups: removal.groups, activeTab };
    }),

  closeContainersBatch: (scope, anchor) =>
    set((state) => {
      const index = state.openTabs.indexOf(anchor);
      if (index < 0) return state;
      if (scope === "all") {
        return {
          openTabs: [CHAT_CONTAINER],
          groups: [[CHAT_CONTAINER]],
          activeTab: CHAT_CONTAINER,
        };
      }
      const anchorGroup = state.groups.findIndex((group) => group.includes(anchor));
      const keep = (tab: ContainerKey): boolean => {
        if (scope === "others") return tab === anchor;
        // right: close tabs to the right in the same group; for ghosts/exclusive, close globally to the right.
        if (anchorGroup < 0) return state.openTabs.indexOf(tab) <= index;
        const group = state.groups[anchorGroup]!;
        const at = group.indexOf(tab);
        return at >= 0 ? at <= group.indexOf(anchor) : false;
      };
      const groups = state.groups
        .map((group) => group.filter(keep))
        .filter((group) => group.length > 0);
      const ghosts = state.openTabs.filter(
        (tab) => !state.groups.some((group) => group.includes(tab)) && keep(tab),
      );
      const openTabs = flattenOpenTabs(groups, ghosts);
      if (openTabs.length === 0) {
        return {
          openTabs: [CHAT_CONTAINER],
          groups: [[CHAT_CONTAINER]],
          activeTab: CHAT_CONTAINER,
        };
      }
      const activeTab = openTabs.includes(state.activeTab) ? state.activeTab : anchor;
      return { openTabs, groups, activeTab };
    }),

  splitContainerBeside: (key, anchor, side) => {
    const state = get();
    if (key === anchor) return false;
    if (!state.openTabs.includes(key) || !state.openTabs.includes(anchor)) return false;
    // Remove key from its old group first (dropping empty group); anchor stays in removal if in the same group.
    // Locating anchorGroup in removal.groups already accounts for any index shift.
    const removal = removeFromGroups(state.groups, key);
    const anchorGroup = removal.groups.findIndex((group) => group.includes(anchor));
    let groups: ContainerKey[][];
    if (anchorGroup >= 0) {
      const insertAt = side === "left" ? anchorGroup : anchorGroup + 1;
      groups = [
        ...removal.groups.slice(0, insertAt),
        [key],
        ...removal.groups.slice(insertAt),
      ];
    } else {
      // anchor is a ghost: promote it into a new group at the right (focused slot),
      // and place key to its left/right.
      const seat: ContainerKey[][] = [...removal.groups, [anchor]];
      const insertAt = side === "left" ? seat.length - 1 : seat.length;
      groups = [...seat.slice(0, insertAt), [key], ...seat.slice(insertAt)];
    }
    const activeTab = key;
    const ghosts = state.openTabs.filter(
      (tab) => tab !== key && tab !== anchor && !groups.some((group) => group.includes(tab)),
    );
    const openTabs = flattenOpenTabs(groups, ghosts);
    if (visibleColumns(state, groups, activeTab) > MAX_PANES) return false;
    set({ openTabs, groups, activeTab });
    return true;
  },

  moveContainerToGroup: (key, toGroupIndex) => {
    const state = get();
    if (!state.openTabs.includes(key)) return false;
    const target = state.groups[toGroupIndex];
    if (!target) return false;
    const removal = removeFromGroups(state.groups, key);
    // If the source group became empty and preceded targetGroupIdx, shift targetGroupIdx left by 1;
    // otherwise (non-empty or ghost) keep targetGroupIdx unchanged.
    const sourceEmptied = removal.groups.length < state.groups.length;
    const adjusted =
      sourceEmptied && removal.fromGroup < toGroupIndex ? toGroupIndex - 1 : toGroupIndex;
    const groups = removal.groups.map((group, gi) => (gi === adjusted ? [...group, key] : group));
    const ghosts = state.openTabs.filter(
      (tab) => tab !== key && !state.groups.some((group) => group.includes(tab)),
    );
    set({
      openTabs: flattenOpenTabs(groups, ghosts),
      groups,
      activeTab: key,
    });
    return true;
  },

  moveContainerBeside: (key, anchor, side) => {
    const state = get();
    if (key === anchor) return true;
    const removal = removeFromGroups(state.groups, key);
    if (removal.fromGroup < 0) return false;
    // Locating anchorGroup in removal.groups already accounts for any index shift.
    const adjustedGroup = removal.groups.findIndex((group) => group.includes(anchor));
    if (adjustedGroup < 0) return false;
    const anchorIndex = removal.groups[adjustedGroup]!.indexOf(anchor);
    const insertAt = side === "left" ? anchorIndex : anchorIndex + 1;
    const groups = removal.groups.map((group, gi) => {
      if (gi !== adjustedGroup) return group;
      const next = [...group];
      next.splice(insertAt, 0, key);
      return next;
    });
    const ghosts = state.openTabs.filter(
      (tab) => tab !== key && !state.groups.some((group) => group.includes(tab)),
    );
    set({ openTabs: flattenOpenTabs(groups, ghosts), groups });
    return true;
  },

  unsplitContainer: (key) => {
    const state = get();
    const removal = removeFromGroups(state.groups, key);
    if (removal.fromGroup < 0 || state.groups.length < 2) return false;
    const groups = removal.groups;
    const ghosts = [
      ...state.openTabs.filter(
        (tab) => tab !== key && !state.groups.some((group) => group.includes(tab)),
      ),
      key,
    ];
    const openTabs = flattenOpenTabs(groups, ghosts);
    // Focus handoff matches closeContainer: right/left neighbor in same group, or next/prev group if empty.
    const activeTab = (() => {
      if (state.activeTab !== key) return state.activeTab;
      const group = state.groups[removal.fromGroup]!;
      const right = group[removal.fromIndex + 1];
      if (right !== undefined) return right;
      const left = group[removal.fromIndex - 1];
      if (left !== undefined) return left;
      const next = groups[Math.min(removal.fromGroup, groups.length - 1)];
      return next ? next[0]! : CHAT_CONTAINER;
    })();
    set({ openTabs, groups, activeTab });
    return true;
  },

  canSplitContainer: (key) => {
    const state = get();
    if (!state.openTabs.includes(key)) return false;
    const removal = removeFromGroups(state.groups, key);
    // Moving an already on-screen container adds no columns; only splitting an off-screen container needs the column check.
    if (removal.fromGroup >= 0) return true;
    return visibleColumns(state, [...removal.groups, [key]], key) <= MAX_PANES;
  },

  openConversation: (container, conversationId) =>
    set((state) => {
      const panes = panesOf(state, container).map((pane) => ({ ...pane, tabs: [...pane.tabs] }));
      let focus = clampFocus(state, container, panes.length);
      const existing = panes.findIndex((pane) => pane.tabs.includes(conversationId));
      if (existing >= 0) {
        // Already open in a pane: focus that pane and activate without creating a duplicate tab.
        focus = existing;
        panes[existing]!.active = conversationId;
      } else {
        const target = panes[focus]!;
        target.tabs.push(conversationId);
        target.active = conversationId;
      }
      return {
        ...ensureVisible(state, container),
        panes: { ...state.panes, [container]: panes },
        focusedPane: { ...state.focusedPane, [container]: focus },
      };
    }),

  clearActiveConversation: (container) =>
    set((state) => {
      const panes = panesOf(state, container);
      const focus = clampFocus(state, container, panes.length);
      if (panes[focus]!.active == null) return state;
      const next = panes.map((pane, i) => (i === focus ? { ...pane, active: null } : pane));
      return { panes: { ...state.panes, [container]: next } };
    }),

  focusPane: (container, index) => {
    const state = get();
    const panes = panesOf(state, container);
    const clamped = Math.max(0, Math.min(index, panes.length - 1));
    const focusChanged = (state.focusedPane[container] ?? 0) !== clamped;
    const inGroup = state.groups.some((group) => group.includes(container));
    const containerChanged = inGroup && state.activeTab !== container;
    if (focusChanged || containerChanged) {
      set({
        ...(containerChanged ? { activeTab: container } : {}),
        ...(focusChanged
          ? { focusedPane: { ...state.focusedPane, [container]: clamped } }
          : {}),
      });
    }
    return panes[clamped]!.active;
  },

  closeConversation: (container, conversationId) => {
    const state = get();
    const panes = panesOf(state, container);
    const paneIdx = panes.findIndex((pane) => pane.tabs.includes(conversationId));
    if (paneIdx < 0) return undefined;
    const focused = clampFocus(state, container, panes.length);
    // Only navigate when the focused column is affected: closing in another container/pane shouldn't change the route.
    const isFocusedColumn = state.activeTab === container && paneIdx === focused;
    const pane = panes[paneIdx]!;
    const tabIdx = pane.tabs.indexOf(conversationId);
    const nextTabs = pane.tabs.filter((id) => id !== conversationId);
    const wasActive = pane.active === conversationId;

    if (nextTabs.length === 0 && panes.length > 1) {
      // Closing the last tab in a multi-pane container collapses that pane.
      const nextPanes = panes.filter((_, i) => i !== paneIdx);
      const nextFocus =
        focused === paneIdx
          ? Math.min(paneIdx, nextPanes.length - 1)
          : focused > paneIdx
            ? focused - 1
            : focused;
      set({
        panes: { ...state.panes, [container]: nextPanes },
        focusedPane: { ...state.focusedPane, [container]: nextFocus },
      });
      return isFocusedColumn ? (nextPanes[nextFocus]!.active ?? null) : undefined;
    }

    const nextActive = wasActive
      ? (nextTabs[Math.min(tabIdx, nextTabs.length - 1)] ?? null)
      : pane.active;
    const nextPanes = panes.map((p, i) => (i === paneIdx ? { tabs: nextTabs, active: nextActive } : p));
    set({ panes: { ...state.panes, [container]: nextPanes } });
    return wasActive && isFocusedColumn ? nextActive : undefined;
  },

  closeConversationsBatch: (container, scope, anchor) => {
    const state = get();
    const panes = panesOf(state, container);
    const paneIdx = panes.findIndex((pane) => pane.tabs.includes(anchor));
    if (paneIdx < 0) return undefined;
    const focused = clampFocus(state, container, panes.length);
    const isFocusedColumn = state.activeTab === container && paneIdx === focused;
    const pane = panes[paneIdx]!;
    const index = pane.tabs.indexOf(anchor);
    const nextTabs =
      scope === "others" ? [anchor] : scope === "right" ? pane.tabs.slice(0, index + 1) : [];

    if (nextTabs.length === 0 && panes.length > 1) {
      const nextPanes = panes.filter((_, i) => i !== paneIdx);
      const nextFocus =
        focused === paneIdx
          ? Math.min(paneIdx, nextPanes.length - 1)
          : focused > paneIdx
            ? focused - 1
            : focused;
      set({
        panes: { ...state.panes, [container]: nextPanes },
        focusedPane: { ...state.focusedPane, [container]: nextFocus },
      });
      return isFocusedColumn ? (nextPanes[nextFocus]!.active ?? null) : undefined;
    }

    const activeStays = pane.active !== null && nextTabs.includes(pane.active);
    const nextActive = activeStays ? pane.active : nextTabs.length > 0 ? anchor : null;
    const nextPanes = panes.map((p, i) => (i === paneIdx ? { tabs: nextTabs, active: nextActive } : p));
    set({ panes: { ...state.panes, [container]: nextPanes } });
    return !activeStays && isFocusedColumn ? nextActive : undefined;
  },

  splitConversation: (container, conversationId, toIndex) => {
    const state = get();
    const panes = panesOf(state, container);
    // Limit is total visible screen columns across all groups' focused containers.
    const onScreen = state.groups.some((group) => group.includes(container));
    if (
      (onScreen ? visibleColumns(state, state.groups, state.activeTab) : panes.length) >= MAX_PANES
    ) {
      return false;
    }
    const fromIdx = panes.findIndex((pane) => pane.tabs.includes(conversationId));
    if (fromIdx < 0) return false;
    const from = panes[fromIdx]!;
    // Source pane only has this one tab: moving it out would collapse the pane immediately, so splitting is meaningless.
    if (from.tabs.length <= 1) return false;
    const tabPos = from.tabs.indexOf(conversationId);
    const fromTabs = from.tabs.filter((id) => id !== conversationId);
    const fromActive =
      from.active === conversationId
        ? (fromTabs[Math.min(tabPos, fromTabs.length - 1)] ?? null)
        : from.active;
    const nextPanes = panes.map((p, i) => (i === fromIdx ? { tabs: fromTabs, active: fromActive } : p));
    const insertAt = Math.max(0, Math.min(toIndex, nextPanes.length));
    nextPanes.splice(insertAt, 0, { tabs: [conversationId], active: conversationId });
    set({
      ...(onScreen && state.activeTab !== container ? { activeTab: container } : {}),
      panes: { ...state.panes, [container]: nextPanes },
      focusedPane: { ...state.focusedPane, [container]: insertAt },
    });
    return true;
  },

  moveConversationToPane: (container, conversationId, toPane) => {
    const state = get();
    const panes = panesOf(state, container);
    const fromIdx = panes.findIndex((pane) => pane.tabs.includes(conversationId));
    const target = Math.max(0, Math.min(toPane, panes.length - 1));
    if (fromIdx < 0) return;
    // Target container becomes active (hand focus to the column where the user dropped).
    const inGroup = state.groups.some((group) => group.includes(container));
    const focusContainer = inGroup && state.activeTab !== container ? { activeTab: container } : {};
    if (fromIdx === target) {
      // Same pane: just activate and focus.
      const nextPanes = panes.map((p, i) => (i === fromIdx ? { ...p, active: conversationId } : p));
      set({
        ...focusContainer,
        panes: { ...state.panes, [container]: nextPanes },
        focusedPane: { ...state.focusedPane, [container]: fromIdx },
      });
      return;
    }
    const from = panes[fromIdx]!;
    const tabPos = from.tabs.indexOf(conversationId);
    const fromTabs = from.tabs.filter((id) => id !== conversationId);
    const fromActive =
      from.active === conversationId
        ? (fromTabs[Math.min(tabPos, fromTabs.length - 1)] ?? null)
        : from.active;
    let nextPanes = panes.map((p, i) => {
      if (i === fromIdx) return { tabs: fromTabs, active: fromActive };
      if (i === target) return { tabs: [...p.tabs, conversationId], active: conversationId };
      return p;
    });
    let nextFocus = target;
    if (fromTabs.length === 0) {
      // Collapse source pane if empty.
      nextPanes = nextPanes.filter((_, i) => i !== fromIdx);
      if (fromIdx < target) nextFocus = target - 1;
    }
    set({
      ...focusContainer,
      panes: { ...state.panes, [container]: nextPanes },
      focusedPane: { ...state.focusedPane, [container]: nextFocus },
    });
  },

  forgetConversation: (conversationId) =>
    set((state) => {
      let touched = false;
      const panesRecord: Record<string, ConversationPane[]> = {};
      const focusedPane = { ...state.focusedPane };
      for (const [key, panes] of Object.entries(state.panes)) {
        const hit = panes.some((pane) => pane.tabs.includes(conversationId));
        if (!hit) {
          panesRecord[key] = panes;
          continue;
        }
        touched = true;
        let next = panes.map((pane) => {
          if (!pane.tabs.includes(conversationId)) return pane;
          const tabIdx = pane.tabs.indexOf(conversationId);
          const tabs = pane.tabs.filter((id) => id !== conversationId);
          const active =
            pane.active === conversationId
              ? (tabs[Math.min(tabIdx, tabs.length - 1)] ?? null)
              : pane.active;
          return { tabs, active };
        });
        if (next.length > 1) {
          // Multi-pane invariant: collapse empty panes; fall back to a single empty pane if all empty.
          const nonEmpty = next.filter((pane) => pane.tabs.length > 0);
          next = nonEmpty.length > 0 ? nonEmpty : [emptyPane()];
          const focusedIdx = clampFocus(state, key, panes.length);
          focusedPane[key] = Math.max(0, Math.min(focusedIdx, next.length - 1));
        }
        panesRecord[key] = next;
      }
      return touched ? { panes: panesRecord, focusedPane } : state;
    }),

  pruneWorkspaces: (validWorkspaceIds) =>
    set((state) => {
      const keep = (key: string) => key === CHAT_CONTAINER || validWorkspaceIds.has(key);
      const stale = state.openTabs.filter((tab) => !keep(tab));
      const staleState =
        Object.keys(state.panes).some((key) => !keep(key)) ||
        Object.keys(state.focusedPane).some((key) => !keep(key)) ||
        state.groups.some((group) => group.some((key) => !keep(key)));
      if (stale.length === 0 && !staleState) return state;
      const groups = state.groups
        .map((group) => group.filter(keep))
        .filter((group) => group.length > 0);
      const ghosts = state.openTabs.filter(
        (tab) => keep(tab) && !state.groups.some((group) => group.includes(tab)),
      );
      const panes = Object.fromEntries(Object.entries(state.panes).filter(([key]) => keep(key)));
      const focusedPane = Object.fromEntries(
        Object.entries(state.focusedPane).filter(([key]) => keep(key)),
      );
      const openTabs = flattenOpenTabs(groups, ghosts);
      if (openTabs.length === 0) {
        return {
          openTabs: [CHAT_CONTAINER],
          groups: [[CHAT_CONTAINER]],
          activeTab: CHAT_CONTAINER,
          panes,
          focusedPane,
        };
      }
      const activeTab = openTabs.includes(state.activeTab) ? state.activeTab : openTabs[0]!;
      return { openTabs, groups, activeTab, panes, focusedPane };
    }),
}));

if (typeof localStorage !== "undefined") {
  useContainerTabsStore.subscribe((state) => {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          openTabs: state.openTabs,
          groups: state.groups,
          activeTab: state.activeTab,
          panes: state.panes,
          focusedPane: state.focusedPane,
        } satisfies PersistedShape),
      );
    } catch {
      /* Quota/private mode: degrade tab state to session-only */
    }
  });
}
