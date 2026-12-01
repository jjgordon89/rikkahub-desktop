// Audit 2-0 (P0) regression tests: under foreign_keys=ON + ON DELETE CASCADE,
// upserting a conversation row must never cascade-delete its pc_message_node rows.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  ensureConversationTables,
  migrateConversationsIntoDb,
  upsertConversationRowInto,
  upsertMessageNodeInto,
} from "./index";
import { ensureMessageFtsTable } from "./fts";
import { message } from "../foundation/utils";
import type { Conversation, MessageNode } from "../foundation/types";

function realSchemaDb(): Database {
  const db = new Database(":memory:");
  // Matches openConversationsDbUnsafe: cascade only triggers with foreign_keys=ON
  db.exec("PRAGMA foreign_keys = ON");
  ensureConversationTables(db);
  ensureMessageFtsTable(db);
  return db;
}

function node(idValue: string, text: string): MessageNode {
  return { id: idValue, messages: [message("USER", [{ type: "text", text }])], selectIndex: 0 };
}

function conv(idValue: string, nodes: MessageNode[], title = "Conversation"): Conversation {
  return {
    id: idValue,
    assistantId: "a1",
    title,
    systemPrompt: null,
    messages: nodes,
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
  };
}

function nodeCount(db: Database, convId: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM pc_message_node WHERE conversation_id = ?").get(convId) as { n: number }).n;
}

describe("2-0 P0 reproduction: INSERT OR REPLACE cascades node deletion", () => {
  test("REPLACE on existing conversation row wipes all nodes on real schema", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "one"), node("n2", "two"), node("n3", "three")])]);
    expect(nodeCount(db, "c1")).toBe(3);
    // Legacy buggy SQL: REPLACE = implicit DELETE (triggers CASCADE) + INSERT
    db.prepare(
      "INSERT OR REPLACE INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("c1", "a1", "Updated title", "", "[]", 0, 1000, 3000);
    expect(nodeCount(db, "c1")).toBe(0); // data loss mechanism
  });
});

describe("upsertConversationRowInto (fixed)", () => {
  test("upserting existing conversation preserves nodes and updates fields", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "one"), node("n2", "two"), node("n3", "three")])]);
    expect(nodeCount(db, "c1")).toBe(3);

    upsertConversationRowInto(db, conv("c1", [], "Title updated mid-stream"));
    expect(nodeCount(db, "c1")).toBe(3); // nodes preserved
    const row = db.prepare("SELECT title, update_at FROM pc_conversation WHERE id = ?").get("c1") as { title: string; update_at: number };
    expect(row.title).toBe("Title updated mid-stream");
    expect(row.update_at).toBe(2000);
  });

  test("streaming flush simulation: repeated conversation upsert + dirty node keeps prior nodes", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "history-1"), node("n2", "history-2")])]);
    // Simulate streaming: 3rd node growing, flushed on every chunk
    const growing = node("n3", "");
    for (const chunk of ["H", "Hi", "Hi world"]) {
      growing.messages[0].parts = [{ type: "text", text: chunk }];
      upsertConversationRowInto(db, conv("c1", [], "Conversation"));
      upsertMessageNodeInto(db, "c1", growing, 2);
    }
    // If process crashes now, history nodes must still be on disk
    expect(nodeCount(db, "c1")).toBe(3);
    const texts = db.prepare("SELECT messages FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index").all("c1") as { messages: string }[];
    expect(texts[0].messages).toContain("history-1");
    expect(texts[1].messages).toContain("history-2");
    expect(texts[2].messages).toContain("Hi world");
  });

  test("inserts new conversation row normally", () => {
    const db = realSchemaDb();
    upsertConversationRowInto(db, conv("c-new", []));
    expect((db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number }).n).toBe(1);
  });
});

describe("upsertMessageNodeInto (fixed)", () => {
  test("upserting existing node updates content without duplicating rows", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "old text")])]);
    upsertMessageNodeInto(db, "c1", node("n1", "new text"), 0);
    expect(nodeCount(db, "c1")).toBe(1);
    const row = db.prepare("SELECT messages FROM pc_message_node WHERE id = ?").get("n1") as { messages: string };
    expect(row.messages).toContain("new text");
  });
});

describe("migrateConversationsIntoDb idempotency", () => {
  test("rerunning same data does not duplicate or conflict", () => {
    const db = realSchemaDb();
    const data = [conv("c1", [node("n1", "one"), node("n2", "two")])];
    migrateConversationsIntoDb(db, data);
    migrateConversationsIntoDb(db, data);
    expect(nodeCount(db, "c1")).toBe(2);
    expect((db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number }).n).toBe(1);
  });

  test("refilling with fewer nodes removes stale nodes", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "one"), node("n2", "two"), node("n3", "three")])]);
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "remaining")])]);
    expect(nodeCount(db, "c1")).toBe(1);
    const ids = db.prepare("SELECT id FROM pc_message_node WHERE conversation_id = ?").all("c1") as { id: string }[];
    expect(ids.map((r) => r.id)).toEqual(["n1"]);
  });
});
