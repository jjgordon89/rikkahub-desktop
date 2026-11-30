// list-row-menu-visibility.test.ts — structural regression guards for trailing "..." row menu buttons.
// Locks className and DOM order invariants directly since jsdom does not evaluate Tailwind variants.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

const SHARED = readFileSync(join(import.meta.dir, "..", "components", "settings", "shared.tsx"), "utf8");
const SIDEBAR = readFileSync(join(import.meta.dir, "..", "components", "ui", "sidebar.tsx"), "utf8");

/** Extract SidebarMenuAction component body so assertions don't match sibling components. */
function menuActionBody(): string {
  const start = SIDEBAR.indexOf("function SidebarMenuAction(");
  expect(start).toBeGreaterThan(-1);
  const end = SIDEBAR.indexOf("function SidebarMenuBadge(", start);
  expect(end).toBeGreaterThan(start);
  return SIDEBAR.slice(start, end);
}

describe("SettingsListRow", () => {
  test("menu open state uses row-root data-menu instead of broken cross-element peer-data", () => {
    expect(SHARED).toContain('data-menu={menuOpen ? "open" : undefined}');
    expect(SHARED).toContain("group-data-[menu=open]/settings-row:opacity-100"); // show "..." when menu opens
    expect(SHARED).toContain("group-data-[menu=open]/settings-row:opacity-0"); // hide badge when menu opens
    expect(SHARED).not.toContain("peer-data-[state=open]");
  });

  test("menu button renders after badge so it stacks on top and stays clickable", () => {
    const badgeIdx = SHARED.indexOf("{badge}");
    const triggerIdx = SHARED.indexOf("<MoreHorizontal");
    expect(badgeIdx).toBeGreaterThan(-1);
    expect(triggerIdx).toBeGreaterThan(-1);
    expect(triggerIdx).toBeGreaterThan(badgeIdx);
  });

  test("badge never intercepts pointer events (pointer-events-none)", () => {
    // opacity:0 still captures clicks in its stacking context unless pointer-events-none is set.
    const badgeWrapIdx = SHARED.indexOf('col-start-1 row-start-1 inline-flex items-center transition-opacity');
    expect(badgeWrapIdx).toBeGreaterThan(-1);
    expect(SHARED.slice(badgeWrapIdx, badgeWrapIdx + 90)).toContain("pointer-events-none");
  });

  test("menu button hidden by default on desktop, revealed on hover/focus-visible", () => {
    expect(SHARED).toContain("opacity-0 group-focus-visible-within/settings-row:opacity-100 group-hover/settings-row:opacity-100");
    // Mouse click :focus should not keep the button visible; disallow group-focus-within.
    expect(SHARED).not.toContain("group-focus-within/settings-row:opacity-100");
  });

  test("keep-at-least-one lists omit delete item when only one entry remains", () => {
    const read = (name: string) =>
      readFileSync(join(import.meta.dir, "..", "components", "settings", name), "utf8");
    expect(read("providers/index.tsx")).toContain(
      "...(settings.providers.length > 1",
    );
    expect(read("providers/index.tsx")).toContain(
      "[deleteRowAction(() => deleteProviderById(provider.id))]",
    );
    expect(read("assistants.tsx")).toContain(
      "...(settings.assistants.length > 1",
    );
    expect(read("assistants.tsx")).toContain(
      "[deleteRowAction(() => removeAssistantById(item.id))]",
    );
  });

  test("all six pages place duplicate in the row menu before delete", () => {
    const read = (name: string) =>
      readFileSync(join(import.meta.dir, "..", "components", "settings", name), "utf8");
    const pages = [
      "assistants.tsx",
      "providers/index.tsx",
      "search.tsx",
      "extensions/mcp.tsx",
      "extensions/skills.tsx",
      "extensions/injection.tsx",
      "extensions/quick-messages.tsx",
      "speech.tsx",
    ];
    for (const page of pages) {
      const source = read(page);
      expect(source).toContain("copyRowAction(");
      // Destructive delete action always comes last.
      const firstCopy = source.indexOf("copyRowAction(");
      const firstDelete = source.indexOf("deleteRowAction(");
      expect(firstCopy).toBeGreaterThan(-1);
      expect(firstDelete).toBeGreaterThan(firstCopy);
    }
    // TTS system voices are excluded from duplicate/delete; ASR has no system rows.
    const tts = read("speech.tsx");
    expect(tts).toContain('provider.type === "system"');
  });
});

describe("SidebarMenuAction", () => {
  test("hover background uses neutral --ds-on-surface instead of --sidebar-accent", () => {
    const body = menuActionBody();
    expect(body).toContain("hover:bg-[var(--ds-on-surface)]");
    // Avoid sidebar-accent which is an opaque solid block in some themes.
    expect(body).not.toContain("hover:bg-sidebar-accent");
  });

  test("showOnHover reveals on hover/focus-visible/open/active and hides on desktop by default", () => {
    const showOnHover = menuActionBody().split("showOnHover &&")[1] ?? "";
    expect(showOnHover).toContain("group-hover/menu-item:opacity-100");
    expect(showOnHover).toContain("group-focus-visible-within/menu-item:opacity-100");
    expect(showOnHover).not.toContain("group-focus-within/menu-item:opacity-100"); // do not pin on mouse focus
    expect(showOnHover).toContain("data-[state=open]:opacity-100");
    expect(showOnHover).toContain("peer-data-[active=true]/menu-button:opacity-100"); // always visible on active row
    expect(showOnHover).toContain("md:opacity-0"); // hidden by default on desktop
  });
});
