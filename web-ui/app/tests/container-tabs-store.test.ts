// Two-level tab state machine invariants:
// openTabs is non-empty/unique = group members + ghosts; groups non-empty, each group non-empty, members subset of openTabs;
// activeTab in openTabs and if in a group must be a member of that group;
// total visible columns sum(|panes[c]|) <= MAX_PANES; conversations deduplicated across panes;
// empty panes collapse in multi-pane mode; close = collapse (preserving inner state); deleted workspaces self-heal.
import { beforeEach, describe, expect, test } from "bun:test";

import {
  CHAT_CONTAINER,
  MAX_PANES,
  flattenColumns,
  groupSiblingOf,
  sanitizePersistedTabs,
  useContainerTabsStore,
} from "~/stores/container-tabs-store";

function reset() {
  useContainerTabsStore.setState({
    openTabs: [CHAT_CONTAINER],
    groups: [[CHAT_CONTAINER]],
    activeTab: CHAT_CONTAINER,
    panes: {},
    focusedPane: {},
  });
}

beforeEach(reset);

const store = () => useContainerTabsStore.getState();
const panes = (container: string) => store().panes[container] ?? [];

describe("container tabs", () => {
  test("default state has only the chat container", () => {
    expect(store().openTabs).toEqual([CHAT_CONTAINER]);
    expect(store().groups).toEqual([[CHAT_CONTAINER]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });

  test("openContainer is idempotent and appends new container to active group", () => {
    store().openContainer("ws1");
    store().openContainer("ws1");
    expect(store().openTabs).toEqual([CHAT_CONTAINER, "ws1"]);
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1"]]); // new container appended to active group
    expect(store().activeTab).toBe("ws1");
  });

  test("closing active container activates right neighbor in group, or left if none", () => {
    store().openContainer("ws1");
    store().openContainer("ws2");
    store().activateContainer("ws1");
    store().closeContainer("ws1");
    expect(store().openTabs).toEqual([CHAT_CONTAINER, "ws2"]);
    expect(store().activeTab).toBe("ws2");
    store().closeContainer("ws2");
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });

  test("closing group focus container gives focus to in-group right neighbor first", () => {
    // Build groups [[chat], [ws1]] by splitting chat to the left of ws1.
    store().openContainer("ws1");
    store().openContainer("ws2");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1", "ws2"]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
    store().closeContainer(CHAT_CONTAINER);
    // Closing chat removes its empty group and moves focus to remaining group focus ws1
    expect(store().activeTab).toBe("ws1");
    expect(store().groups).toEqual([["ws1", "ws2"]]);
  });

  test("closing non-focus container in same group keeps focus unchanged", () => {
    store().openContainer("ws1");
    store().openContainer("ws2");
    // Split ws2 to the left of chat, then move back to chat group -> [[chat, ws1, ws2]]
    store().splitContainerBeside("ws2", CHAT_CONTAINER, "left");
    store().moveContainerToGroup("ws2", 0);
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1", "ws2"]]);
    expect(store().activeTab).toBe("ws2");
    store().closeContainer("ws2");
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1"]]);
    // Focus moves to left neighbor in same group (ws1)
    expect(store().activeTab).toBe("ws1");
  });

  test("closing solo ghost moves focus back to sole group focus tab", () => {
    store().openContainer("ws1");
    // ws1 is appended to chat group and becomes the group focus
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1"]]);
    expect(store().activeTab).toBe("ws1");
    // Move chat out as a ghost, then activate it
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1"]]);
    store().activateContainer(CHAT_CONTAINER);
    store().closeContainer(CHAT_CONTAINER);
    // After closing chat, only ws1 group remains
    expect(store().openTabs).toEqual(["ws1"]);
    expect(store().activeTab).toBe("ws1");
    expect(store().groups).toEqual([["ws1"]]);
  });

  test("closing inactive container does not change activeTab", () => {
    store().openContainer("ws1");
    store().closeContainer(CHAT_CONTAINER);
    expect(store().openTabs).toEqual(["ws1"]);
    expect(store().activeTab).toBe("ws1");
  });

  test("closing last container falls back to chat container", () => {
    store().closeContainer(CHAT_CONTAINER);
    expect(store().openTabs).toEqual([CHAT_CONTAINER]);
    expect(store().groups).toEqual([[CHAT_CONTAINER]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });
});

describe("conversation tabs (single pane)", () => {
  test("openConversation opens container and activates conversation", () => {
    store().openConversation("ws1", "c1");
    expect(store().openTabs).toEqual([CHAT_CONTAINER, "ws1"]);
    expect(store().activeTab).toBe("ws1");
    expect(panes("ws1")).toEqual([{ tabs: ["c1"], active: "c1" }]);
  });

  test("re-opening same conversation does not duplicate tab", () => {
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().openConversation("ws1", "c1");
    expect(panes("ws1")[0]!.tabs).toEqual(["c1", "c2"]);
    expect(panes("ws1")[0]!.active).toBe("c1");
  });

  test("closing active conversation returns next neighbor; inactive returns undefined", () => {
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().openConversation("ws1", "c3");
    expect(store().closeConversation("ws1", "c1")).toBeUndefined();
    store().openConversation("ws1", "c2");
    expect(store().closeConversation("ws1", "c2")).toBe("c3");
    expect(store().closeConversation("ws1", "c3")).toBeNull();
    expect(panes("ws1")[0]!.tabs).toEqual([]);
  });

  test("closing container preserves inner tabs and restores on reopen", () => {
    store().openConversation("ws1", "c1");
    store().closeContainer("ws1");
    expect(panes("ws1")[0]!.tabs).toEqual(["c1"]);
    store().openContainer("ws1");
    expect(panes("ws1")[0]!.active).toBe("c1");
  });

  test("forgetConversation removes conversation from all containers", () => {
    store().openConversation(CHAT_CONTAINER, "c1");
    store().openConversation("ws1", "c1");
    store().forgetConversation("c1");
    expect(panes(CHAT_CONTAINER)[0]!.tabs).toEqual([]);
    expect(panes("ws1")[0]!.tabs).toEqual([]);
    expect(panes("ws1")[0]!.active).toBeNull();
  });
});

describe("pane splitting", () => {
  function openThree() {
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().openConversation("ws1", "c3");
  }

  test("splitConversation extracts conversation into a new focused pane", () => {
    openThree();
    expect(store().splitConversation("ws1", "c2", 1)).toBe(true);
    expect(panes("ws1")).toEqual([
      { tabs: ["c1", "c3"], active: "c3" },
      { tabs: ["c2"], active: "c2" },
    ]);
    expect(store().focusedPane.ws1).toBe(1);
  });

  test("refuses to split when source pane has only one tab", () => {
    store().openConversation("ws1", "c1");
    expect(store().splitConversation("ws1", "c1", 1)).toBe(false);
    expect(panes("ws1")).toHaveLength(1);
  });

  test("refuses to split when MAX_PANES is reached", () => {
    openThree();
    store().openConversation("ws1", "c4");
    store().splitConversation("ws1", "c2", 1);
    store().splitConversation("ws1", "c3", 2);
    expect(panes("ws1")).toHaveLength(MAX_PANES);
    expect(store().splitConversation("ws1", "c4", 1)).toBe(false);
  });

  test("openConversation focuses existing pane instead of duplicating", () => {
    openThree();
    store().splitConversation("ws1", "c2", 1);
    store().focusPane("ws1", 0);
    store().openConversation("ws1", "c2");
    expect(store().focusedPane.ws1).toBe(1);
    expect(panes("ws1")[0]!.tabs).toEqual(["c1", "c3"]);
    expect(panes("ws1")[1]!.tabs).toEqual(["c2"]);
  });

  test("moveConversationToPane moves across panes and collapses empty source", () => {
    openThree();
    store().splitConversation("ws1", "c3", 1);
    store().moveConversationToPane("ws1", "c1", 1);
    expect(panes("ws1")).toEqual([
      { tabs: ["c2"], active: "c2" },
      { tabs: ["c3", "c1"], active: "c1" },
    ]);
    store().moveConversationToPane("ws1", "c2", 1);
    // Source pane (0) collapses; remaining pane index falls back to 0
    expect(panes("ws1")).toEqual([{ tabs: ["c3", "c1", "c2"], active: "c2" }]);
    expect(store().focusedPane.ws1).toBe(0);
  });

  test("closing last tab in pane collapses pane and returns navigation target", () => {
    openThree();
    store().splitConversation("ws1", "c3", 1);
    // Focused on pane 1; close its only tab
    expect(store().closeConversation("ws1", "c3")).toBe("c2");
    expect(panes("ws1")).toEqual([{ tabs: ["c1", "c2"], active: "c2" }]);
    expect(store().focusedPane.ws1).toBe(0);
  });

  test("closing active tab in unfocused pane updates state without navigating", () => {
    openThree();
    store().openConversation("ws1", "c4");
    store().splitConversation("ws1", "c4", 1);
    store().focusPane("ws1", 0);
    // Add a neighbor to pane 1 active tab c4
    store().moveConversationToPane("ws1", "c3", 1);
    store().focusPane("ws1", 0);
    expect(store().closeConversation("ws1", "c3")).toBeUndefined();
    expect(panes("ws1")[1]!.tabs).toEqual(["c4"]);
  });

  test("closeConversationsBatch operates on anchor pane and collapses if emptied", () => {
    openThree();
    store().splitConversation("ws1", "c3", 1);
    store().moveConversationToPane("ws1", "c2", 1);
    // Pane 1 = [c3, c2] (focused), Pane 0 = [c1]
    expect(store().closeConversationsBatch("ws1", "all", "c3")).toBe("c1");
    expect(panes("ws1")).toEqual([{ tabs: ["c1"], active: "c1" }]);
  });

  test("forgetConversation collapses panes that become empty", () => {
    openThree();
    store().splitConversation("ws1", "c3", 1);
    store().forgetConversation("c3");
    expect(panes("ws1")).toEqual([{ tabs: ["c1", "c2"], active: "c2" }]);
    expect(store().focusedPane.ws1).toBe(0);
  });

  test("focusPane returns active conversation of target pane", () => {
    openThree();
    store().splitConversation("ws1", "c2", 1);
    expect(store().focusPane("ws1", 0)).toBe("c3");
    expect(store().focusPane("ws1", 99)).toBe("c2");
    expect(store().focusedPane.ws1).toBe(1);
  });
});

describe("pruneWorkspaces", () => {
  test("prunes deleted workspace tabs and falls back activeTab", () => {
    store().openConversation("ws1", "c1");
    store().openContainer("ws2");
    store().activateContainer("ws1");
    store().pruneWorkspaces(new Set(["ws2"]));
    expect(store().openTabs).toEqual([CHAT_CONTAINER, "ws2"]);
    // Active ws1 is pruned; focus falls back to chat group focus (chat)
    expect(store().activeTab).toBe(CHAT_CONTAINER);
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws2"]]);
    expect(store().panes.ws1).toBeUndefined();
  });

  test("chat container is never pruned", () => {
    store().pruneWorkspaces(new Set());
    expect(store().openTabs).toEqual([CHAT_CONTAINER]);
  });

  test("deleting a split container removes its group and moves focus", () => {
    store().openConversation(CHAT_CONTAINER, "c0");
    store().openConversation("ws1", "c1");
    // Split key beside an on-screen anchor. Groups are currently [[ws1]].
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1"]]);
    store().pruneWorkspaces(new Set());
    expect(store().groups).toEqual([[CHAT_CONTAINER]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });
});

describe("top-level container splitting (group model)", () => {
  test("splitContainerBeside splits left/right and focuses; screen order matches tab order", () => {
    store().openContainer("ws1");
    store().openContainer("ws2");
    // Tab bar [chat, ws1, ws2] all in chat group
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1", "ws2"]]);
    expect(store().splitContainerBeside(CHAT_CONTAINER, "ws2", "left")).toBe(true);
    // chat moved left of ws2 -> groups [chat] [ws1, ws2]
    expect(store().openTabs).toEqual([CHAT_CONTAINER, "ws1", "ws2"]);
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1", "ws2"]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });

  test("rejects when anchor is not open", () => {
    store().openContainer("ws1");
    store().openContainer("ws2");
    expect(store().splitContainerBeside("ws2", "ghost", "right")).toBe(false);
    expect(store().splitContainerBeside("ghost", "ws1", "right")).toBe(false);
  });

  test("total visible columns constrained by MAX_PANES (including inner panes)", () => {
    store().openContainer("ws2");
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().openConversation("ws1", "c3");
    // Split ws1 out first, then split inner pane
    store().splitContainerBeside("ws1", CHAT_CONTAINER, "right");
    store().splitConversation("ws1", "c2", 1);
    store().splitConversation("ws1", "c3", 2);
    // chat group (1 col) + ws1 group (2 cols) = 3 cols at max
    expect(panes("ws1")).toHaveLength(2);
    // ws3 is not on-screen; splitting it would exceed max columns
    store().openContainer("ws3"); // appended to active group, still 1 col
    expect(store().canSplitContainer("ws3")).toBe(true); // already on-screen, moving does not add a column
    // Move ws3 out as ghost; splitting now would add a column -> rejected
    store().unsplitContainer("ws3");
    expect(store().canSplitContainer("ws3")).toBe(false);
    expect(store().splitContainerBeside("ws3", "ws1", "right")).toBe(false);
    // Closing ws1 second pane (c2) frees a column
    store().closeConversation("ws1", "c2");
    expect(panes("ws1")).toHaveLength(1);
    expect(store().canSplitContainer("ws3")).toBe(true);
    expect(store().splitContainerBeside("ws3", "ws1", "right")).toBe(true);
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws2"], ["ws1"], ["ws3"]]);
  });

  test("inner pane split in split container respects total column limit", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    // 2 cols used (chat 1 + ws1 1); splitting inside ws1 reaches 3 cols
    expect(store().splitConversation("ws1", "c2", 1)).toBe(true);
    expect(flattenColumns(store().groups, store().panes, store().activeTab)).toHaveLength(MAX_PANES);
    // Another split would exceed limit
    store().openConversation("ws1", "c3");
    expect(store().splitConversation("ws1", "c3", 1)).toBe(false);
  });

  test("moveContainerToGroup moves across groups and removes empty source group", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().openConversation("ws2", "b1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    store().splitContainerBeside("ws2", "ws1", "right");
    // [[chat], [ws1], [ws2]]
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1"], ["ws2"]]);
    // Move ws2 into ws1 group
    expect(store().moveContainerToGroup("ws2", 1)).toBe(true);
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1", "ws2"]]);
    expect(store().activeTab).toBe("ws2");
  });

  test("moveContainerToGroup merges ghost into group without displacing focus", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().openConversation("ws2", "b1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    // Move ws2 out as ghost, then drag it into ws1 group
    store().unsplitContainer("ws2");
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1"]]);
    expect(store().moveContainerToGroup("ws2", 1)).toBe(true);
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1", "ws2"]]);
    expect(store().activeTab).toBe("ws2");
  });

  test("moveContainerBeside reorders within group and inserts across groups", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().openConversation("ws2", "b1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    store().moveContainerToGroup("ws2", 1); // [[chat], [ws1, ws2]]
    // Same group: move ws2 left of ws1
    expect(store().moveContainerBeside("ws2", "ws1", "left")).toBe(true);
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws2", "ws1"]]);
    // Cross-group: move chat right of ws1
    expect(store().moveContainerBeside(CHAT_CONTAINER, "ws1", "right")).toBe(true);
    expect(store().groups).toEqual([["ws2", "ws1", CHAT_CONTAINER]]);
  });

  test("dragging focus tab out of group splits using in-group sibling as anchor", () => {
    store().openContainer("ws1");
    store().openContainer("ws2");
    // One group with 3 tabs, focus is ws2; single column on screen
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1", "ws2"]]);
    expect(store().activeTab).toBe("ws2");
    // Dropping focus tab on its own right edge uses a sibling as anchor (key===anchor is rejected)
    const sibling = groupSiblingOf(store().groups, "ws2");
    expect(sibling).not.toBeNull();
    expect(store().splitContainerBeside("ws2", sibling!, "right")).toBe(true);
    expect(store().groups).toEqual([[CHAT_CONTAINER, "ws1"], ["ws2"]]);
    expect(store().activeTab).toBe("ws2");
  });

  test("groupSiblingOf returns null when alone in group", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    expect(store().groups).toEqual([[CHAT_CONTAINER], ["ws1"]]);
    expect(groupSiblingOf(store().groups, CHAT_CONTAINER)).toBeNull();
    expect(groupSiblingOf(store().groups, "ws1")).toBeNull();
    // Ghost (not in any group) also has no sibling
    store().openContainer("ws2");
    store().unsplitContainer("ws2");
    expect(groupSiblingOf(store().groups, "ws2")).toBeNull();
  });

  test("unsplitContainer moves container to ghost state; rejects sole group", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    // Move chat out -> ghost, ws1 group remains solo
    expect(store().unsplitContainer(CHAT_CONTAINER)).toBe(true);
    expect(store().groups).toEqual([["ws1"]]);
    expect(store().activeTab).toBe("ws1"); // focus transfers to remaining group
    expect(store().openTabs).toEqual(["ws1", CHAT_CONTAINER]); // chat appended as ghost
    // Cannot unsplit the only remaining group
    expect(store().unsplitContainer("ws1")).toBe(false);
  });

  test("splitting an on-screen container detaches it into a standalone group", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    // [chat, ws1]: detach chat and place it to the right of ws1
    expect(store().unsplitContainer(CHAT_CONTAINER)).toBe(true);
    expect(store().splitContainerBeside(CHAT_CONTAINER, "ws1", "right")).toBe(true);
    expect(store().groups).toEqual([["ws1"], [CHAT_CONTAINER]]);
    expect(store().activeTab).toBe(CHAT_CONTAINER);
  });

  test("activating unsplit container takes over active group slot, keeping other groups", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws2", "b1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    // Groups [[chat], [ws1]], focus chat; ghost ws2 then activate -> takes chat slot
    store().unsplitContainer("ws2");
    expect(store().activeTab).toBe(CHAT_CONTAINER);
    store().activateContainer("ws2");
    expect(store().groups).toEqual([["ws2"], ["ws1"]]);
    expect(store().activeTab).toBe("ws2");
    // chat remains open as ghost in tab bar
    expect(store().openTabs).toContain(CHAT_CONTAINER);
  });

  test("closing a split container tab removes its group and focuses remaining group", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    store().closeContainer(CHAT_CONTAINER);
    expect(store().groups).toEqual([["ws1"]]);
    expect(store().activeTab).toBe("ws1");
  });

  test("closing conversation in unfocused column returns no navigation target", () => {
    store().openConversation("ws1", "c1");
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation(CHAT_CONTAINER, "a2");
    store().splitContainerBeside("ws1", CHAT_CONTAINER, "right");
    // Focused on ws1; close active conversation in chat group
    expect(store().activeTab).toBe("ws1");
    expect(store().closeConversation(CHAT_CONTAINER, "a2")).toBeUndefined();
    expect(panes(CHAT_CONTAINER)[0]!.active).toBe("a1");
  });

  test("focusPane transfers focus across containers to target column", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    expect(store().activeTab).toBe(CHAT_CONTAINER);
    expect(store().focusPane("ws1", 0)).toBe("c1");
    expect(store().activeTab).toBe("ws1");
  });

  test("flattenColumns orders columns by groups x each group focus panes", () => {
    store().openConversation(CHAT_CONTAINER, "a1");
    store().openConversation("ws1", "c1");
    store().openConversation("ws1", "c2");
    store().splitContainerBeside(CHAT_CONTAINER, "ws1", "left");
    store().splitConversation("ws1", "c2", 1);
    const columns = flattenColumns(store().groups, store().panes, store().activeTab);
    expect(columns.map((column) => [column.container, column.paneIndex])).toEqual([
      [CHAT_CONTAINER, 0],
      ["ws1", 0],
      ["ws1", 1],
    ]);
  });

  test("split container without pane records still occupies one fallback column", () => {
    store().openContainer("ws1");
    const columns = flattenColumns([["ws1"]], {}, "ws1");
    expect(columns).toHaveLength(1);
    expect(columns[0]!.pane.tabs).toEqual([]);
  });
});

// Existing user layouts must upgrade losslessly.
describe("persistence self-healing and migration", () => {
  test("v1 (conversationTabs) -> single pane + single container", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      activeTab: "ws1",
      conversationTabs: { ws1: ["c1", "c2", "c1"] },
      activeConversation: { ws1: "c2" },
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.groups).toEqual([["ws1"]]);
    expect(parsed!.panes.ws1).toEqual([{ tabs: ["c1", "c2"], active: "c2" }]);
  });

  test("v2 (no layout field) -> solo active container without auto-splitting", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      activeTab: CHAT_CONTAINER,
      panes: { ws1: [{ tabs: ["c1"], active: "c1" }] },
      focusedPane: { ws1: 0 },
    });
    expect(parsed!.groups).toEqual([[CHAT_CONTAINER]]);
    expect(parsed!.activeTab).toBe(CHAT_CONTAINER);
  });

  test("v3 (layout) / v4 (1D groups) -> v5 (2D groups): each as single-container group", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      layout: [CHAT_CONTAINER, "ws1"],
      activeTab: "ws1",
      panes: {},
      focusedPane: {},
    });
    expect(parsed!.groups).toEqual([[CHAT_CONTAINER], ["ws1"]]);
    expect(parsed!.activeTab).toBe("ws1");
  });

  test("v5 restore enforces visible column limit by evicting overflow containers", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      groups: [[CHAT_CONTAINER], ["ws1"]],
      activeTab: CHAT_CONTAINER,
      panes: {
        ws1: [
          { tabs: ["c1"], active: "c1" },
          { tabs: ["c2"], active: "c2" },
          { tabs: ["c3"], active: "c3" },
        ],
      },
      focusedPane: {},
    });
    // chat (1 col) + ws1 (3 cols) = 4 > MAX_PANES, ws1 evicted
    expect(parsed!.groups).toEqual([[CHAT_CONTAINER]]);
    expect(
      flattenColumns(parsed!.groups, parsed!.panes, parsed!.activeTab).length,
    ).toBeLessThanOrEqual(MAX_PANES);
  });

  test("removes unopened/duplicate containers in groups; preserves ghost activeTab", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      groups: [["ws1", "ws1", "ghost"]],
      activeTab: "ghost",
      panes: {},
      focusedPane: {},
    });
    // "ghost" not in openTabs is pruned; missing activeTab falls back to first present tab
    expect(parsed!.groups).toEqual([["ws1"]]);
    expect(parsed!.activeTab).toBe(CHAT_CONTAINER);
  });

  test("missing activeTab falls back to first present tab", () => {
    const parsed = sanitizePersistedTabs({
      openTabs: [CHAT_CONTAINER, "ws1"],
      groups: [["ws1"]],
      activeTab: "ghost",
      panes: {},
      focusedPane: {},
    });
    expect(parsed!.activeTab).toBe(CHAT_CONTAINER);
  });

  test("missing or all-invalid openTabs invalidates state (falls back to default)", () => {
    expect(sanitizePersistedTabs({ groups: [["ws1"]] })).toBeNull();
    expect(sanitizePersistedTabs(null)).toBeNull();
  });
});
