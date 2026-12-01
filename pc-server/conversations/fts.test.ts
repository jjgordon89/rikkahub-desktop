// Unit tests for conversations/fts (trigram MATCH, short LIKE fallback, incremental sync, rebuild).
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import {
  clearAllFts,
  deleteConversationFts,
  ensureMessageFtsTable,
  ftsRowCount,
  rebuildFtsFromNodeTable,
  replaceNodeFts,
  searchMessageFts,
} from "./fts";
import type { MessageNode } from "../foundation/types";
import { message } from "../foundation/utils";

function freshDb(): Database {
  const db = new Database(":memory:");
  ensureMessageFtsTable(db);
  return db;
}

function node(id: string, texts: string[]): MessageNode {
  return {
    id,
    messages: texts.map((text) => message("USER", [{ type: "text", text }])),
    selectIndex: 0,
  } as MessageNode;
}

describe("replaceNodeFts / searchMessageFts", () => {
  test("CJK query >= 3 chars uses MATCH and returns payload and snippet", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["今天天气真好，我们去公园散步吧"]));
    const hits = searchMessageFts(db, "天气真好");
    expect(hits).toHaveLength(1);
    expect(hits[0].conversationId).toBe("c1");
    expect(hits[0].nodeId).toBe("n1");
    expect(hits[0].snippet).toContain("[");
    expect(hits[0].snippet).toContain("天气真好");
  });

  test("English search is case-insensitive", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["The Quick Brown Fox"]));
    expect(searchMessageFts(db, "quick brown")).toHaveLength(1);
  });

  test("2-char CJK query uses LIKE fallback with [match] highlight", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["今天天气真好"]));
    const hits = searchMessageFts(db, "天气");
    expect(hits).toHaveLength(1);
    expect(hits[0].snippet).toContain("[天气]");
  });

  test("matches hyphens and special characters literally via phrase escaping", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["marker unique-search-12345 end"]));
    expect(searchMessageFts(db, "unique-search-12345")).toHaveLength(1);
    expect(searchMessageFts(db, "unique-nomatch-99999")).toHaveLength(0);
  });

  test("treats LIKE wildcards (% _) literally", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["discount 5% off"]));
    replaceNodeFts(db, "c1", node("n2", ["five percent"]));
    const hits = searchMessageFts(db, "5%");
    expect(hits).toHaveLength(1);
    expect(hits[0].nodeId).toBe("n1");
  });

  test("replaceNodeFts replaces old text so previous content no longer matches", () => {
    const db = freshDb();
    const n = node("n1", ["old content here"]);
    replaceNodeFts(db, "c1", n);
    expect(searchMessageFts(db, "old content")).toHaveLength(1);
    replaceNodeFts(db, "c1", node("n1", ["new words entirely"]));
    expect(searchMessageFts(db, "old content")).toHaveLength(0);
    expect(searchMessageFts(db, "new words")).toHaveLength(1);
  });

  test("ignores empty queries and empty message texts", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", [""]));
    expect(ftsRowCount(db)).toBe(0);
    expect(searchMessageFts(db, "  ")).toEqual([]);
  });
});

describe("deleteConversationFts / clearAllFts", () => {
  test("deleteConversationFts removes only the target conversation's rows", () => {
    const db = freshDb();
    replaceNodeFts(db, "c1", node("n1", ["alpha text"]));
    replaceNodeFts(db, "c2", node("n2", ["beta text"]));
    deleteConversationFts(db, ["c1"]);
    expect(searchMessageFts(db, "alpha")).toHaveLength(0);
    expect(searchMessageFts(db, "beta")).toHaveLength(1);
    clearAllFts(db);
    expect(ftsRowCount(db)).toBe(0);
  });
});

describe("rebuildFtsFromNodeTable", () => {
  test("rebuilds index from pc_message_node while skipping corrupted JSON", () => {
    const db = freshDb();
    db.exec(`CREATE TABLE pc_message_node (
      id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL,
      node_index INTEGER NOT NULL, messages TEXT NOT NULL DEFAULT '[]', select_index INTEGER NOT NULL DEFAULT 0
    )`);
    const good = JSON.stringify(node("n1", ["rebuild target text"]).messages);
    db.prepare("INSERT INTO pc_message_node VALUES (?, ?, ?, ?, ?)").run("n1", "c1", 0, good, 0);
    db.prepare("INSERT INTO pc_message_node VALUES (?, ?, ?, ?, ?)").run("n2", "c1", 1, "{corrupt", 0);
    const rebuilt = rebuildFtsFromNodeTable(db);
    expect(rebuilt).toBe(1);
    expect(searchMessageFts(db, "rebuild target")).toHaveLength(1);
  });
});
