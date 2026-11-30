// tests/exported-image.test.tsx — Export image dual-toggle semantics (aligned with Android b2d73a65 / 9023945)
//
// includeReasoning controls whether reasoning appears at all; expandReasoning controls whether it renders
// expanded or as a collapsed header. Locks all three states:
//   include=false -> omitted; include=true+expand=false -> collapsed header only;
//   include=true+expand=true -> header + body.
import { describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ExportedImage } from "~/components/message/exported-image";
import type { MessageDto } from "~/types";

const messages: MessageDto[] = [
  {
    id: "m1",
    role: "ASSISTANT",
    modelId: "test-model",
    parts: [
      { type: "reasoning", reasoning: "Let me think about the structure", createdAt: "2026-10-05T00:00:00Z", finishedAt: "2026-10-05T00:00:02Z" },
      { type: "text", text: "Here is the answer" },
    ],
  } as unknown as MessageDto,
];

function render(includeReasoning: boolean, expandReasoning: boolean): string {
  return renderToStaticMarkup(
    React.createElement(ExportedImage, {
      ref: undefined,
      title: "t",
      messages,
      includeReasoning,
      expandReasoning,
    }),
  );
}

// Visible marker for collapsed header: message_parts.deep_thinking title (en-US).
const HEADER_MARK = "Deep Thinking";

describe("exported image dual toggles (includeReasoning / expandReasoning)", () => {
  test("include=false: omits reasoning completely (no header or body)", () => {
    const html = render(false, true);
    expect(html).not.toContain(HEADER_MARK);
    expect(html).not.toContain("Let me think about the structure");
    expect(html).toContain("Here is the answer");
  });

  test("include=true + expand=false: collapsed header only (title present, body omitted)", () => {
    const html = render(true, false);
    expect(html).toContain(HEADER_MARK);
    expect(html).not.toContain("Let me think about the structure");
    expect(html).toContain("Here is the answer");
  });

  test("include=true + expand=true: expanded (both title and body present)", () => {
    const html = render(true, true);
    expect(html).toContain(HEADER_MARK);
    expect(html).toContain("Let me think about the structure");
    expect(html).toContain("Here is the answer");
  });
});
