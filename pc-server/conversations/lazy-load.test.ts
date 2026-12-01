// Unit tests for live DB read primitives: metadata loading, single-conversation node reads, and full assembly (used by migration/import merge).
// The ensure/mark state machine depends on state and conversationsDb singletons, covered by request-chain smoke and E2E tests.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { loadAllConversationsFromDb, loadConversationMetasFromDb, loadConversationNodesFromDb } from "./index";
import { message } from "../foundation/utils";

function seededDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE pc_conversation (
      id TEXT PRIMARY KEY NOT NULL, assistant_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
      system_prompt TEXT NOT NULL DEFAULT '',
      suggestions TEXT NOT NULL DEFAULT '[]', is_pinned INTEGER NOT NULL DEFAULT 0,
      create_at INTEGER NOT NULL, update_at INTEGER NOT NULL
    );
    CREATE TABLE pc_message_node (
      id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, node_index INTEGER NOT NULL,
      messages TEXT NOT NULL DEFAULT '[]', select_index INTEGER NOT NULL DEFAULT 0
    );
  `);
  const conv = db.prepare("INSERT INTO pc_conversation VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  conv.run("c-new", "a1", "Newer conversation", "", '["s1"]', 1, 2000, 2100);
  conv.run("c-old", "a1", "Older conversation", "sys", "[]", 0, 1000, 1100);
  const node = db.prepare("INSERT INTO pc_message_node VALUES (?, ?, ?, ?, ?)");
  const msgs = (texts: string[]) => JSON.stringify(texts.map((t) => message("USER", [{ type: "text", text: t }])));
  // Insert out of order intentionally to verify node_index sorting
  node.run("n2", "c-old", 1, msgs(["Second node"]), 0);
  node.run("n1", "c-old", 0, msgs(["First node"]), 2);
  node.run("n3", "c-new", 0, "{corrupt json", 0);
  return db;
}

describe("loadConversationMetasFromDb", () => {
  test("loads metadata only: empty messages, fields restored, descending create_at order", () => {
    const metas = loadConversationMetasFromDb(seededDb());
    expect(metas.map((c) => c.id)).toEqual(["c-new", "c-old"]);
    expect(metas[0].messages).toEqual([]);
    expect(metas[0].isPinned).toBe(true);
    expect(metas[0].chatSuggestions).toEqual(["s1"]);
    expect(metas[1].systemPrompt).toBe("sys");
  });
});

describe("loadConversationNodesFromDb", () => {
  test("assembles by node_index and restores selectIndex", () => {
    const nodes = loadConversationNodesFromDb(seededDb(), "c-old");
    expect(nodes.map((n) => n.id)).toEqual(["n1", "n2"]);
    expect(nodes[0].selectIndex).toBe(2);
    expect(nodes[0].messages[0].parts).toEqual([{ type: "text", text: "First node" }]);
  });

  test("corrupted node JSON yields empty messages array without throwing", () => {
    const nodes = loadConversationNodesFromDb(seededDb(), "c-new");
    expect(nodes).toHaveLength(1);
    expect(nodes[0].messages).toEqual([]);
  });
});

describe("loadAllConversationsFromDb", () => {
  test("matches combination of metadata and per-conversation nodes", () => {
    const all = loadAllConversationsFromDb(seededDb());
    expect(all.map((c) => c.id)).toEqual(["c-new", "c-old"]);
    expect(all[1].messages.map((n) => n.id)).toEqual(["n1", "n2"]);
  });
});
