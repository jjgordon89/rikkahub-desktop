// assistants/recovery.test.ts — Behavioral lock for orphaned assistant recovery (matches mobile b9c0d3b7).
// Locks: scan = assistant ids referenced by conversations but missing from settings (sorted by conv count desc);
// recover = create placeholder assistants (defaultAssistant shape, preserving id so conversations reappear),
// idempotent, preserves active assistantId, and safely no-ops when live DB is unavailable.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-asst-recovery-"));

// json-store state is an exported let (live binding); destructuring would freeze it at undefined — access via namespace.
const jsonStore = await import("../persistence/json-store");
const { setState, flushSaveState } = jsonStore;
const { defaultState } = await import("../app-config/defaults");
const { openConversationsDb, ensureConversationTables, getConversationsDb } = await import("../conversations");
const { recoverMissingAssistants, scanMissingAssistants } = await import("./recovery");
const { defaultAssistant } = await import("./index");

import type { State } from "../foundation/types";

const priorState = jsonStore.state;

function seedState(assistantIds: string[]): void {
  const base = defaultState();
  const assistants = assistantIds.map((id) => ({ ...defaultAssistant(), id, name: `Assistant ${id}` }));
  setState({
    ...base,
    settings: { ...base.settings, assistants, assistantId: assistantIds[0] ?? "" },
  } as unknown as State);
  openConversationsDb();
  const db = getConversationsDb()!;
  ensureConversationTables(db);
  db.exec("DELETE FROM pc_conversation");
}

afterAll(async () => {
  await flushSaveState();
  setState(priorState);
});

describe("scanMissingAssistants", () => {
  test("conversations referencing deleted assistants -> returns missing ids sorted by count desc", () => {
    seedState(["alive-1"]);
    const db = getConversationsDb()!;
    const ins = db.prepare(
      "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    ins.run("c1", "dead-2", "Orphan A", "", "[]", 0, 1000, 1000);
    ins.run("c2", "dead-2", "Orphan B", "", "[]", 0, 2000, 2000);
    ins.run("c3", "dead-1", "Orphan C", "", "[]", 0, 3000, 3000);
    ins.run("c4", "alive-1", "Normal", "", "[]", 0, 4000, 4000);

    const missing = scanMissingAssistants();
    expect(missing).toEqual([
      { assistantId: "dead-2", conversationCount: 2 },
      { assistantId: "dead-1", conversationCount: 1 },
    ]);
  });

  test("all conversations have registered assistants -> empty", () => {
    seedState(["alive-1"]);
    const db = getConversationsDb()!;
    db.exec("DELETE FROM pc_conversation");
    db.prepare(
      "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES ('c1', 'alive-1', '', '', '[]', 0, 1, 1)",
    ).run();
    expect(scanMissingAssistants()).toEqual([]);
  });
});

describe("recoverMissingAssistants", () => {
  test("creates numbered placeholder assistants for all missing ids, preserves selection, idempotent", () => {
    seedState(["alive-1"]);
    const db = getConversationsDb()!;
    const ins = db.prepare(
      "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES (?, ?, '', '', '[]', 0, ?, ?)",
    );
    ins.run("c1", "dead-2", 100, 100);
    ins.run("c2", "dead-2", 150, 150);
    ins.run("c3", "dead-1", 200, 200);

    const recovered = recoverMissingAssistants();
    expect(recovered).toBe(2);
    const ids = jsonStore.state.settings.assistants.map((a) => a.id);
    expect(ids).toContain("dead-1");
    expect(ids).toContain("dead-2");
    // Preserve current selection: recovery only restores conversation visibility
    expect(jsonStore.state.settings.assistantId).toBe("alive-1");
    // Readable/editable name, defaultAssistant shape (no invented fields); higher conv count numbered first
    const placeholder = jsonStore.state.settings.assistants.find((a) => a.id === "dead-2")!;
    expect(placeholder.name).toBe("Recovered Assistant 1");
    expect(placeholder.messageTemplate).toBe("{{ message }}");

    // Idempotent: subsequent scan and recovery return zero
    expect(scanMissingAssistants()).toEqual([]);
    expect(recoverMissingAssistants()).toBe(0);
  });
});
