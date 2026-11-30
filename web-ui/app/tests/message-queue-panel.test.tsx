// Structural & behavioral lock for message-queue-panel.
//
// Locks the post-fix layout invariants:
//   1. Panel renders inside queueSlot with no width/border/bg shell of its own.


//   2. Normal state only has per-item edit/remove; paused state shows error + resume.

//   3. Queue tab attaches outside the top of the input card (mx-2, -mb-3, --ds-queue-surface).



//   4. Compact rows: no hint line, single-line truncate, tight leading-4.5 + py-0.5.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MessageQueuePanel } from "~/components/input/message-queue-panel";
import { TooltipProvider } from "~/components/ui/tooltip";
import type { MessageQueueSnapshotDto } from "~/types/dto";
import i18n from "~/i18n";

function render(queue: MessageQueueSnapshotDto): string {
  return renderToStaticMarkup(
    React.createElement(
      TooltipProvider,
      null,
      React.createElement(MessageQueuePanel, { conversationId: "c1", queue }),
    ),
  );
}

const ITEM = { id: "q1", preview: "Is this directory interesting?", hasAttachments: false, createdAt: 1 };

describe("message queue panel layout", () => {
  test("renders nothing when queue is empty or null", () => {
    expect(render(null)).toBe("");
    expect(render({ items: [], held: null })).toBe("");
  });

  test("has no width or card shell classes of its own", () => {
    const html = render({ items: [ITEM], held: null });
    const rootClass = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
    expect(rootClass).not.toContain("rounded-2xl");
    expect(rootClass).not.toContain("border");
    expect(rootClass).not.toContain("bg-");
    expect(rootClass).not.toContain("shadow");
  });

  test("normal state: no hint line and no pause/stop controls", () => {
    const html = render({ items: [ITEM], held: null });
    expect(html).toContain(ITEM.preview);
    // Normal state omits paused banner and duplicate pause/resume/stop buttons.
    expect(html).not.toContain("data-held=");
    expect(html).not.toContain("lucide-pause");
    expect(html).not.toContain("lucide-play");
    expect(html).not.toContain(i18n.t("input:chat.stop_generating"));
  });

  test("shows FIFO index numbers only when multiple items are queued", () => {
    const single = render({ items: [ITEM], held: null });
    expect(single).not.toContain(">1<");
    const multi = render({
      items: [ITEM, { ...ITEM, id: "q2", preview: "second message" }],
      held: null,
    });
    expect(multi).toContain(">1<");
    expect(multi).toContain(">2<");
  });

  test("paused states: failed uses warning styling; interrupted uses neutral styling", () => {
    const failed = render({ items: [ITEM], held: "failed" });
    expect(failed).toContain(i18n.t("input:queue.held_failed"));
    expect(failed).toContain(i18n.t("input:queue.resume"));
    expect(failed).toContain('data-held="failed"');
    expect(failed).toContain("text-amber-600");
    expect(failed).toContain("lucide-triangle-alert");

    const interrupted = render({ items: [ITEM], held: "interrupted" });
    expect(interrupted).toContain(i18n.t("input:queue.held_interrupted"));
    expect(interrupted).toContain(i18n.t("input:queue.resume"));
    expect(interrupted).toContain('data-held="interrupted"');
    expect(interrupted).not.toContain("text-amber-600");
    expect(interrupted).not.toContain("lucide-triangle-alert");
    expect(interrupted).toContain("lucide-pause");
    // Distinct copy for failed vs interrupted.
    expect(i18n.t("input:queue.held_failed")).not.toBe(i18n.t("input:queue.held_interrupted"));
  });

  test("each queued item truncates to a single line with tight spacing", () => {
    const html = render({ items: [ITEM], held: null });
    // truncate = nowrap + ellipsis so long prompts stay on one line.
    expect(html).toContain("truncate");
    expect(html).toContain("leading-4.5");
    expect(html).toContain("py-0.5");
  });

  test("hides edit on attachment items while keeping remove", () => {
    // Action labels live inside Tooltip, so assert by icon class.
    const withAttachment = render({
      items: [{ ...ITEM, preview: "", hasAttachments: true }],
      held: null,
    });
    expect(withAttachment).toContain(i18n.t("input:queue.attachment"));
    expect(withAttachment).not.toContain("lucide-pencil");
    expect(withAttachment).toContain("lucide-trash");

    // Plain text items show both actions.
    const textOnly = render({ items: [ITEM], held: null });
    expect(textOnly).toContain("lucide-pencil");
    expect(textOnly).toContain("lucide-trash");
  });

  test("actions are visible by default rather than hidden until hover", () => {
    const html = render({ items: [ITEM], held: null });
    // Avoid opacity-0 so users can discover edit/remove actions without hovering.
    expect(html).not.toContain("opacity-0 ");
    expect(html).toContain("group-hover:opacity-100");
  });
});


// Queue tab shell lives in chat-input.tsx; assert source structure for external top-attached tab.



describe("queue tab shell (attached above input card)", () => {
  const SOURCE = readFileSync(
    join(import.meta.dir, "..", "components", "input", "chat-input.tsx"),
    "utf8",
  );
  const WRAPPER = SOURCE.match(/\{queueSlot \? \(\s*<div className="([^"]*)"/)?.[1] ?? "";

  test("renders no empty shell when queueSlot is null", () => {
    expect(SOURCE).toContain("{queueSlot ? (");
  });

  test("renders tab outside and before the input card", () => {
    expect(SOURCE.indexOf("{queueSlot ? (")).toBeGreaterThan(-1);
    expect(SOURCE.indexOf("{queueSlot ? (")).toBeLessThan(SOURCE.indexOf("chat-input-box"));
  });

  test("uses horizontal inset (mx-2) and bottom tuck (-mb-3)", () => {
    expect(WRAPPER).toContain("mx-2");
    expect(WRAPPER).not.toContain("-mx-2");
    expect(WRAPPER).toContain("-mb-3");
    expect(WRAPPER).not.toContain("-mx-3");
    expect(WRAPPER).not.toContain("-mt-3");
  });

  test("uses matching top radius and --ds-queue-surface tint", () => {
    expect(WRAPPER).toContain("rounded-t-[var(--ds-chat-composer-radius)]");
    expect(WRAPPER).toContain("bg-[var(--ds-queue-surface)]");
  });

  test("defines --ds-queue-surface in both light and dark themes", () => {
    const css = readFileSync(join(import.meta.dir, "..", "app.css"), "utf8");
    const hits = [...css.matchAll(/--ds-queue-surface:/g)];
    expect(hits.length).toBeGreaterThanOrEqual(2);
    // Semi-transparent tint (mixed with transparent) so it adapts to dark/patterned themes.
    for (const m of css.matchAll(/--ds-queue-surface:([^;]*);/g)) {
      expect(m[1]).toContain("transparent");
    }
  });
});
