// B1 regression: collectConversationReferencedFileIds SQLite pushdown matches full JS regex scan.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { collectConversationReferencedFileIds, ensureConversationTables } from "./index";
import { collectPcFileRefs } from "../backup/file-refs";

function seedDb(): InstanceType<typeof Database> {
  const db = new Database(":memory:");
  ensureConversationTables(db);
  const insertNode = db.prepare(
    "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, ?)",
  );
  db.prepare("INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at, mode_injection_ids, lorebook_ids) VALUES ('c1','a','t','','[]',0,1,1,'[]','[]')").run();
  // Includes both ref forms, unrelated text, and duplicate refs across nodes
  insertNode.run("n1", "c1", 0, JSON.stringify([{ type: "image", url: "/api/files/12/content" }]), 0);
  insertNode.run("n2", "c1", 1, JSON.stringify([{ type: "text", text: "see /api/files/34/content and /api/files/12/content" }]), 0);
  insertNode.run("n3", "c1", 2, JSON.stringify([{ type: "text", text: "no references here" }]), 0);
  return db;
}

describe("collectConversationReferencedFileIds (B1 SQLite ref collection)", () => {
  test("matches full JS regex scan on the same nodes", () => {
    const db = seedDb();
    const viaSql = new Set<number>();
    collectConversationReferencedFileIds(db, viaSql);

    // Baseline: legacy JS regex scan over all message rows
    const viaJs = new Set<number>();
    for (const row of db.prepare("SELECT messages FROM pc_message_node").all() as { messages: string }[]) {
      collectPcFileRefs(row.messages, viaJs);
    }

    expect(viaSql).toEqual(viaJs);
    expect([...viaSql].sort((a, b) => a - b)).toEqual([12, 34]);
    db.close();
  });

  test("returns empty set on empty DB or no references", () => {
    const db = new Database(":memory:");
    ensureConversationTables(db);
    const ids = new Set<number>();
    collectConversationReferencedFileIds(db, ids);
    expect(ids.size).toBe(0);
    db.close();
  });
});
