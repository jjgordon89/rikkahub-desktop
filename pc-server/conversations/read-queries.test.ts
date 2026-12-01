// read-queries unit tests (DB-first batch 1): sort invariants, assistant filtering, field hydration, fault tolerance.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";

import { ensureConversationTables } from "./index";
import {
  conversationExistsInDb,
  countConversations,
  getConversationMeta,
  listAllConversationMetas,
  listConversationMetas,
  pagedConversationMetas,
  recentConversationMetas,
} from "./read-queries";

function seededDb(): Database {
  // Use real schema (ensureConversationTables) instead of a private copy so column additions
  // (e.g. workspace columns) never drift from META_COLUMNS.
  const db = new Database(":memory:");
  ensureConversationTables(db);
  const ins = db.prepare(
    "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // a1 has 3 conversations: c3 newest, c1 oldest but most recently updated; b1 belongs to another assistant
  ins.run("c1", "a1", "First", "sys", '["s"]', 1, 1000, 9000);
  ins.run("c2", "a1", "Second", "", "[]", 0, 2000, 2100);
  ins.run("c3", "a1", "Third", "", "{bad json", 0, 3000, 3100);
  ins.run("b1", "a2", "Other", "", "[]", 0, 5000, 5100);
  return db;
}

describe("listConversationMetas", () => {
  test("ordered by create_at DESC (matching legacy array order), filtered by assistant, empty messages", () => {
    const metas = listConversationMetas(seededDb(), "a1");
    expect(metas.map((m) => m.id)).toEqual(["c3", "c2", "c1"]);
    expect(metas.every((m) => m.messages.length === 0)).toBe(true);
  });

  test("hydrates fields and tolerates corrupt suggestions JSON", () => {
    const metas = listConversationMetas(seededDb(), "a1");
    const c1 = metas.find((m) => m.id === "c1")!;
    expect(c1.isPinned).toBe(true);
    expect(c1.systemPrompt).toBe("sys");
    expect(c1.chatSuggestions).toEqual(["s"]);
    const c3 = metas.find((m) => m.id === "c3")!;
    expect(c3.chatSuggestions).toEqual([]);
  });
});

describe("recentConversationMetas", () => {
  test("ordered by update_at DESC + exclude id + limit", () => {
    const metas = recentConversationMetas(seededDb(), "a1", "c3", 10);
    expect(metas.map((m) => m.id)).toEqual(["c1", "c2"]);
    expect(recentConversationMetas(seededDb(), "a1", undefined, 1).map((m) => m.id)).toEqual(["c1"]);
  });
});

describe("helper queries", () => {
  test("count across assistants, exists, single meta", () => {
    const db = seededDb();
    expect(countConversations(db)).toBe(4);
    expect(listAllConversationMetas(db)).toHaveLength(4);
    expect(conversationExistsInDb(db, "b1")).toBe(true);
    expect(conversationExistsInDb(db, "nope")).toBe(false);
    expect(getConversationMeta(db, "c2")?.title).toBe("Second");
    expect(getConversationMeta(db, "nope")).toBeNull();
  });
});

describe("pagedConversationMetas (Topic 2 J-family)", () => {
  test("sort: pinned first -> updateAt DESC; tie-break by createAt/id DESC", () => {
    const db = seededDb();
    // c1 pinned (updateAt 9000); c2/c3 unpinned, updateAt 2100/3100
    const { items, total } = pagedConversationMetas(db, "a1", 0, 10);
    expect(items.map((m) => m.id)).toEqual(["c1", "c3", "c2"]);
    expect(total).toBe(3);
  });

  test("pagination bounds: offset/limit/total/complete non-overlapping pages", () => {
    const db = seededDb();
    const p1 = pagedConversationMetas(db, "a1", 0, 2);
    const p2 = pagedConversationMetas(db, "a1", 2, 2);
    expect(p1.items.map((m) => m.id)).toEqual(["c1", "c3"]);
    expect(p2.items.map((m) => m.id)).toEqual(["c2"]);
    expect(p1.total).toBe(3);
    expect(pagedConversationMetas(db, "a1", 99, 10).items).toEqual([]);
    expect(pagedConversationMetas(db, "a2", 0, 10).items.map((m) => m.id)).toEqual(["b1"]);
  });

  test("element-wise equivalent to legacy JS pipeline (random data with updateAt/isPinned ties)", () => {
    const db = new Database(":memory:");
    ensureConversationTables(db);
    const ins = db.prepare(
      "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Deliberately create many ties: 3 updateAt values, 5 createAt values, ~1/3 pinned
    let seed = 42;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 200; i++) {
      ins.run(`c${String(i).padStart(3, "0")}`, "a1", `t${i}`, "", "[]", rand(3) === 0 ? 1 : 0, 1000 + rand(5), 5000 + rand(3));
    }
    // Legacy JS pipeline: createAt DESC, id DESC base order (listConversationMetas) + stable sort
    const reference = listConversationMetas(db, "a1")
      .sort((a, b) => Number(b.isPinned) - Number(a.isPinned) || b.updateAt - a.updateAt)
      .map((m) => m.id);
    const sql = pagedConversationMetas(db, "a1", 0, 200).items.map((m) => m.id);
    expect(sql).toEqual(reference);
    // Any page slice matches the full-list slice
    for (const [off, lim] of [[0, 7], [7, 7], [50, 30], [195, 10]] as const) {
      expect(pagedConversationMetas(db, "a1", off, lim).items.map((m) => m.id)).toEqual(reference.slice(off, off + lim));
    }
  });
});
