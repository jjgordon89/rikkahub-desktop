// Full audit R1-1 (3) regression test: batched startup migration into SQLite.
// The old single-transaction bulk load blocked the event loop and lost all progress on crash.
// Batched version must: (1) persist all data, (2) advance progress callback to total, (3) be idempotent on retry.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { ensureConversationTables, migrateConversationsIntoDbBatched } from "./index";
import { ensureMessageFtsTable } from "./fts";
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
  return { id: idValue, messages: [message("USER", [{ type: "text", text }])], selectIndex: 0 };
}

function conv(idValue: string): Conversation {
  return {
    id: idValue,
    assistantId: "a1",
    title: `Conversation ${idValue}`,
    systemPrompt: null,
    messages: [node(`${idValue}-n1`, `Content ${idValue}`)],
    chatSuggestions: [],
    isPinned: false,
    createAt: 1000,
    updateAt: 2000,
  };
}

describe("migrateConversationsIntoDbBatched (R1-1 batched import)", () => {
  test("batched commit: all data persisted + progress advances to total", async () => {
    const db = realSchemaDb();
    const convs = ["c1", "c2", "c3", "c4", "c5"].map(conv);
    const progress: [number, number][] = [];
    await migrateConversationsIntoDbBatched(db, convs, 2, (done, total) => progress.push([done, total]));

    expect(progress).toEqual([[2, 5], [4, 5], [5, 5]]);
    const convCount = (db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number }).n;
    const nodeCount = (db.prepare("SELECT COUNT(*) AS n FROM pc_message_node").get() as { n: number }).n;
    expect(convCount).toBe(5);
    expect(nodeCount).toBe(5);
  });

  test("idempotent retry: re-running produces no duplicate rows (crash recovery)", async () => {
    const db = realSchemaDb();
    const convs = ["c1", "c2", "c3"].map(conv);
    // Simulate crash mid-migration: only first two items imported
    await migrateConversationsIntoDbBatched(db, convs.slice(0, 2), 1);
    // Re-run full import after restart
    await migrateConversationsIntoDbBatched(db, convs, 2);

    const convCount = (db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number }).n;
    const nodeCount = (db.prepare("SELECT COUNT(*) AS n FROM pc_message_node").get() as { n: number }).n;
    expect(convCount).toBe(3);
    expect(nodeCount).toBe(3);
  });
});
