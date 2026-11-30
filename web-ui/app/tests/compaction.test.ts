// Compaction boundary display contract (lib/compaction.ts).
import { describe, expect, it } from "bun:test";

import { isCompactionBoundaryMessage } from "~/lib/compaction";

describe("isCompactionBoundaryMessage", () => {
  it("detects compaction via annotations and tolerates missing annotations", () => {
    expect(
      isCompactionBoundaryMessage({ annotations: [{ type: "compaction_boundary" }] }),
    ).toBe(true);
    expect(
      isCompactionBoundaryMessage({ annotations: [{ type: "model_call_error", message: "x" }] }),
    ).toBe(false);
    expect(isCompactionBoundaryMessage({ annotations: [] })).toBe(false);
    expect(
      isCompactionBoundaryMessage({ annotations: undefined as unknown as [] }),
    ).toBe(false);
  });
});
