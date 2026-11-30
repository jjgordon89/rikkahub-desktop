// copy-name tests: "(N)" suffix naming convention for duplicated items (matching forkConversationTitle).
import { describe, expect, test } from "bun:test";

import { copyItemName, copySkillDirName } from "~/lib/copy-name";

describe("copyItemName (generic item names)", () => {
  test("first copy -> Name (1); next copy -> (2)", () => {
    const taken = new Set(["Chat"]);
    expect(copyItemName("Chat", taken)).toBe("Chat (1)");
    taken.add("Chat (1)");
    expect(copyItemName("Chat", taken)).toBe("Chat (2)");
  });

  test("strips existing (N) suffix before incrementing", () => {
    const taken = new Set(["Chat", "Chat (1)", "Chat (2)"]);
    expect(copyItemName("Chat (1)", taken)).toBe("Chat (3)");
    expect(copyItemName("Chat (2)", taken)).toBe("Chat (3)");
  });

  test("skips occupied candidate names to first free slot", () => {
    const taken = new Set(["Chat", "Chat (1)", "Chat (3)"]);
    expect(copyItemName("Chat", taken)).toBe("Chat (2)");
    expect(copyItemName("Chat (1)", taken)).toBe("Chat (2)");
    expect(copyItemName("Chat (3)", taken)).toBe("Chat (4)");
  });

  test("preserves alphabetic suffixes; empty name falls back to Copy", () => {
    expect(copyItemName("Chat (abc)", new Set())).toBe("Chat (abc) (1)");
    expect(copyItemName("  ", new Set())).toBe("Copy (1)");
  });
});

describe("copySkillDirName (skill dir names, no parentheses)", () => {
  test("first copy -> name-1; strips existing -n and skips occupied", () => {
    expect(copySkillDirName("demo-skill", new Set())).toBe("demo-skill-1");
    expect(copySkillDirName("demo-skill-1", new Set(["demo-skill", "demo-skill-1"]))).toBe("demo-skill-2");
    const taken = new Set(["demo-skill", "demo-skill-1", "demo-skill-3"]);
    expect(copySkillDirName("demo-skill", taken)).toBe("demo-skill-2");
  });

  test("preserves alphanumeric suffixes", () => {
    expect(copySkillDirName("gen-2x", new Set())).toBe("gen-2x-1");
  });
});
