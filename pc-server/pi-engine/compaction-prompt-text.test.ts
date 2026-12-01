// Drift guard: asserts PI_COMPACTION_PROMPT matches vendor SUMMARIZATION_PROMPT verbatim.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { PI_COMPACTION_PROMPT } from "./compaction-prompt-text";

describe("PI_COMPACTION_PROMPT matches vendor source", () => {
  test("SUMMARIZATION_PROMPT matches verbatim", async () => {
    const vendorPath = join(
      import.meta.dir,
      "../../pi/packages/coding-agent/src/core/compaction/compaction.ts",
    );
    const source = await Bun.file(vendorPath).text();
    // Extract template literal body up to closing backtick.
    const match = source.match(/const SUMMARIZATION_PROMPT = `([\s\S]*?)`;/);
    expect(match).not.toBeNull();
    expect(PI_COMPACTION_PROMPT).toBe(match![1]!);
  });
});
