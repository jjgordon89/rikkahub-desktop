// Topic 2 H-c regression tests: streaming dirty flushes skip FTS sync; stream-end reconcile rebuilds FTS.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { ensureConversationTables, migrateConversationsIntoDb, upsertMessageNodeInto } from "./index";
import { ensureMessageFtsTable, replaceNodeFts, searchMessageFts } from "./fts";
import { message } from "../foundation/utils";
import type { Conversation, MessageNode } from "../foundation/types";

function realSchemaDb(): Database {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  ensureConversationTables(db);
  ensureMessageFtsTable(db);
  return db;
}

function node(idValue: string, text: string): MessageNode {
  return { id: idValue, messages: [message("ASSISTANT", [{ type: "text", text }])], selectIndex: 0 };
}

function conv(idValue: string, nodes: MessageNode[]): Conversation {
  return {
    id: idValue,
    assistantId: "a1",
    title: "Conversation",
    systemPrompt: null,
    messages: nodes,
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
  };
}

function ftsTexts(db: Database, nodeId: string): string[] {
  return (db.prepare("SELECT text FROM pc_message_fts WHERE node_id = ?").all(nodeId) as { text: string }[]).map((r) => r.text);
}

describe("H-c: streaming flush skips FTS", () => {
  test("syncFts=false writes node row without touching FTS", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "initial")])]);
    expect(ftsTexts(db, "n1")).toEqual(["initial"]);

    upsertMessageNodeInto(db, "c1", node("n1", "initial plus new content"), 0, false);
    // Node row updated
    const row = db.prepare("SELECT messages FROM pc_message_node WHERE id = ?").get("n1") as { messages: string };
    expect(row.messages).toContain("initial plus new content");
    // FTS retains old value
    expect(ftsTexts(db, "n1")).toEqual(["initial"]);
  });

  test("default syncFts replaces old FTS row with new text", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n1", "old")])]);
    upsertMessageNodeInto(db, "c1", node("n1", "new text"), 0);
    expect(ftsTexts(db, "n1")).toEqual(["new text"]);
  });

  test("full streaming lifecycle: skipped FTS flushes converge on stream-end reconcile", () => {
    const db = realSchemaDb();
    migrateConversationsIntoDb(db, [conv("c1", [node("n0", "user question")])]);

    // Streaming: node n1 grows frame by frame with syncFts=false
    const growing = node("n1", "");
    for (const text of ["The", "The answer is", "The answer is forty-two"]) {
      growing.messages[0].parts = [{ type: "text", text }];
      upsertMessageNodeInto(db, "c1", growing, 1, false);
      expect(ftsTexts(db, "n1")).toEqual([]); // FTS untouched during streaming
    }

    // Stream end: reconcile indexes final text
    replaceNodeFts(db, "c1", growing);
    expect(ftsTexts(db, "n1")).toEqual(["The answer is forty-two"]);
    // Search hits final text with no stale intermediate rows
    const hits = searchMessageFts(db, "forty-two");
    expect(hits.length).toBe(1);
    expect(hits[0]!.nodeId).toBe("n1");
  });
});
