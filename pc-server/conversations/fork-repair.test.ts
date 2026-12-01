// Regression test for fork primary-key theft bug: legacy forks reused source node ids, so UPSERT ON CONFLICT(id) moved source
// conversation node rows under the fork (source showed empty after reload; deleting fork cascade-deleted data permanently).
// Verifies repairForkNodeTheft restores stolen prefixes with new ids to victim conversations on the real schema.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { ensureConversationTables, upsertConversationRowInto, upsertMessageNodeInto } from "./index";
import { ensureMessageFtsTable } from "./fts";
import { repairForkNodeTheft } from "./fork-repair";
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

function conv(idValue: string, title: string, createAt: number, updateAt: number): Conversation {
  return {
    id: idValue,
    assistantId: "a1",
    title,
    systemPrompt: null,
    messages: [],
    chatSuggestions: [],
    isPinned: false,
    createAt,
    updateAt,
  };
}

function seedNodes(db: Database, convId: string, nodes: MessageNode[]): void {
  nodes.forEach((n, i) => upsertMessageNodeInto(db, convId, n, i));
}

function nodeRows(db: Database, convId: string): Array<{ id: string; node_index: number; messages: string }> {
  return db
    .prepare("SELECT id, node_index, messages FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index")
    .all(convId) as Array<{ id: string; node_index: number; messages: string }>;
}

/** Simulate legacy bug: fork persists using source node ids, stealing rows from source conversation. */
function simulateBuggyFork(db: Database, source: Conversation, sourceNodes: MessageNode[], forkId: string, prefixLength: number, forkAt: number): void {
  const fork = conv(forkId, source.title ? `${source.title} Fork` : "Fork", forkAt, forkAt);
  upsertConversationRowInto(db, fork);
  seedNodes(db, forkId, sourceNodes.slice(0, prefixLength));
}

describe("fork node PK theft: bug reproduction", () => {
  test("legacy fork reusing node ids empties source conversation in DB", () => {
    const db = realSchemaDb();
    const source = conv("src", "Old Conv", 1000, 2000);
    const nodes = [node("n1", "first"), node("n2", "second"), node("n3", "third")];
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", nodes);
    simulateBuggyFork(db, source, nodes, "fork", 3, 3000);
    expect(nodeRows(db, "src")).toHaveLength(0);
    expect(nodeRows(db, "fork")).toHaveLength(3);
  });
});

describe("repairForkNodeTheft", () => {
  test("empty victim (forked from last message): restores full prefix with new ids, fork untouched", () => {
    const db = realSchemaDb();
    const source = conv("src", "Old Conv", 1000, 2000);
    const nodes = [node("n1", "first"), node("n2", "second"), node("n3", "third")];
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", nodes);
    simulateBuggyFork(db, source, nodes, "fork", 3, 3000);

    const outcome = repairForkNodeTheft(db);
    expect(outcome).toEqual({ repaired: 1, skipped: 0 });
    const restored = nodeRows(db, "src");
    expect(restored.map((r) => r.node_index)).toEqual([0, 1, 2]);
    expect(restored.map((r) => JSON.parse(r.messages)[0].parts[0].text)).toEqual(["first", "second", "third"]);
    // New ids: do not collide with original ids held by fork
    expect(restored.some((r) => ["n1", "n2", "n3"].includes(r.id))).toBe(false);
    expect(nodeRows(db, "fork")).toHaveLength(3);
    // FTS rebuilt: restored text is searchable by conversation
    const fts = db.prepare("SELECT COUNT(*) c FROM pc_message_fts WHERE conversation_id = 'src'").get() as { c: number };
    expect(fts.c).toBe(3);
  });

  test("missing-prefix victim (forked from middle): restores only stolen prefix", () => {
    const db = realSchemaDb();
    const source = conv("src", "Old Conv", 1000, 2000);
    const nodes = [node("n1", "first"), node("n2", "second"), node("n3", "third"), node("n4", "fourth")];
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", nodes);
    simulateBuggyFork(db, source, nodes, "fork", 2, 3000);
    expect(nodeRows(db, "src").map((r) => r.node_index)).toEqual([2, 3]);

    const outcome = repairForkNodeTheft(db);
    expect(outcome).toEqual({ repaired: 1, skipped: 0 });
    const restored = nodeRows(db, "src");
    expect(restored.map((r) => r.node_index)).toEqual([0, 1, 2, 3]);
    expect(restored.map((r) => JSON.parse(r.messages)[0].parts[0].text)).toEqual(["first", "second", "third", "fourth"]);
  });

  test("reverse theft (source later persisted and reclaimed rows): fork restores prefix from source", () => {
    const db = realSchemaDb();
    // Final state: source holds all 4 nodes; fork only has its later nodes (index 2..3), prefix 0..1 reclaimed.
    const source = conv("src", "Old Conv", 1000, 5000);
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", [node("n1", "first"), node("n2", "second"), node("n3", "third"), node("n4", "fourth")]);
    const fork = conv("fork", "Old Conv Fork", 3000, 4000);
    upsertConversationRowInto(db, fork);
    upsertMessageNodeInto(db, "fork", node("f3", "fork-new-1"), 2);
    upsertMessageNodeInto(db, "fork", node("f4", "fork-new-2"), 3);

    const outcome = repairForkNodeTheft(db);
    expect(outcome).toEqual({ repaired: 1, skipped: 0 });
    const restored = nodeRows(db, "fork");
    expect(restored.map((r) => r.node_index)).toEqual([0, 1, 2, 3]);
    expect(restored.map((r) => JSON.parse(r.messages)[0].parts[0].text)).toEqual(["first", "second", "fork-new-1", "fork-new-2"]);
    expect(nodeRows(db, "src")).toHaveLength(4);
  });

  test("legitimately empty conversation (user cleared messages after fork) is not falsely repaired", () => {
    const db = realSchemaDb();
    // update_at(6000) > fork create_at(3000): cleared after fork, skip
    const source = conv("src", "Old Conv", 1000, 6000);
    upsertConversationRowInto(db, source);
    const fork = conv("fork", "Old Conv Fork", 3000, 3000);
    upsertConversationRowInto(db, fork);
    seedNodes(db, "fork", [node("f1", "first")]);

    const outcome = repairForkNodeTheft(db);
    expect(outcome).toEqual({ repaired: 0, skipped: 1 });
    expect(nodeRows(db, "src")).toHaveLength(0);
  });

  test("skips when no matching fork found (deleted/renamed); idempotent on re-run", () => {
    const db = realSchemaDb();
    const orphan = conv("orphan", "Unpaired", 1000, 2000);
    upsertConversationRowInto(db, orphan);
    const source = conv("src", "Old Conv", 1000, 2000);
    const nodes = [node("n1", "first"), node("n2", "second")];
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", nodes);
    simulateBuggyFork(db, source, nodes, "fork", 2, 3000);

    expect(repairForkNodeTheft(db)).toEqual({ repaired: 1, skipped: 1 });
    expect(repairForkNodeTheft(db)).toEqual({ repaired: 0, skipped: 1 });
    expect(nodeRows(db, "orphan")).toHaveLength(0);
  });

  test("chained forks (fork of fork): iterates to fixed point and restores each level", () => {
    const db = realSchemaDb();
    // Final state: deepest fork holds all node rows; source and intermediate fork are emptied
    const source = conv("src", "Old Conv", 1000, 2000);
    const nodes = [node("n1", "first"), node("n2", "second")];
    upsertConversationRowInto(db, source);
    seedNodes(db, "src", nodes);
    simulateBuggyFork(db, source, nodes, "fork1", 2, 3000);
    const fork1 = conv("fork1", "Old Conv Fork", 3000, 3000);
    simulateBuggyFork(db, fork1, nodes, "fork2", 2, 4000);
    expect(nodeRows(db, "src")).toHaveLength(0);
    expect(nodeRows(db, "fork1")).toHaveLength(0);
    expect(nodeRows(db, "fork2")).toHaveLength(2);

    const outcome = repairForkNodeTheft(db);
    expect(outcome).toEqual({ repaired: 2, skipped: 0 });
    expect(nodeRows(db, "src")).toHaveLength(2);
    expect(nodeRows(db, "fork1")).toHaveLength(2);
    expect(nodeRows(db, "fork2")).toHaveLength(2);
  });
});
