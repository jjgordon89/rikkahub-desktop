// conversations/fts.ts — Full-text message search (FTS5 trigram)
// Queries >= 3 chars use MATCH (phrase-escaped); 1-2 char queries use indexed LIKE.
// Virtual tables lack foreign keys, so conversation deletion must clean up FTS rows explicitly.
import type { Database } from "bun:sqlite";
import type { MessageNode } from "../foundation/types";
import { textFromParts } from "../foundation/utils";

export interface MessageFtsHit {
  conversationId: string;
  nodeId: string;
  messageId: string;
  snippet: string;
}

export function ensureMessageFtsTable(db: Database): void {
  db.exec(
    "CREATE VIRTUAL TABLE IF NOT EXISTS pc_message_fts USING fts5(text, conversation_id UNINDEXED, node_id UNINDEXED, message_id UNINDEXED, tokenize='trigram')",
  );
}

/** Rebuild FTS rows for a single node (delete then insert non-empty message texts). */
export function replaceNodeFts(db: Database, conversationId: string, node: MessageNode): void {
  db.prepare("DELETE FROM pc_message_fts WHERE node_id = ?").run(node.id);
  const insert = db.prepare(
    "INSERT INTO pc_message_fts (text, conversation_id, node_id, message_id) VALUES (?, ?, ?, ?)",
  );
  for (const message of node.messages ?? []) {
    if (!message?.id) continue;
    const text = textFromParts(message.parts ?? []);
    if (!text) continue;
    insert.run(text, conversationId, node.id, message.id);
  }
}

export function deleteConversationFts(db: Database, conversationIds: string[]): void {
  if (conversationIds.length === 0) return;
  const stmt = db.prepare("DELETE FROM pc_message_fts WHERE conversation_id = ?");
  for (const conversationId of conversationIds) stmt.run(conversationId);
}

export function clearAllFts(db: Database): void {
  db.exec("DELETE FROM pc_message_fts");
}

export function ftsRowCount(db: Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM pc_message_fts").get() as { n: number } | null;
  return row?.n ?? 0;
}

/**
 * Rebuild the entire FTS index from pc_message_node (used on upgrade or self-healing).
 */
export function rebuildFtsFromNodeTable(db: Database): number {
  const nodes = db.prepare("SELECT id, conversation_id, messages, select_index FROM pc_message_node").all() as Array<{
    id: string;
    conversation_id: string;
    messages: string;
    select_index: number;
  }>;
  let rebuilt = 0;
  const txn = db.transaction(() => {
    clearAllFts(db);
    for (const row of nodes) {
      let messages: MessageNode["messages"];
      try {
        messages = JSON.parse(row.messages);
      } catch {
        continue; // skip corrupted node rather than failing rebuild
      }
      if (!Array.isArray(messages) || messages.length === 0) continue;
      replaceNodeFts(db, row.conversation_id, { id: row.id, messages, selectIndex: row.select_index });
      rebuilt += 1;
    }
  });
  txn();
  return rebuilt;
}

/** Escape query as a double-quoted FTS phrase. */
function ftsPhrase(query: string): string {
  return `"${query.replaceAll('"', '""')}"`;
}

/** Escape LIKE pattern characters (% _ \\). */
function likePattern(query: string): string {
  return `%${query.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`;
}

/** Build [match] highlight snippet for the LIKE fallback path. */
function manualSnippet(text: string, query: string, window = 24): string {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(query.toLowerCase());
  if (idx < 0) return text.slice(0, window * 2);
  const start = Math.max(0, idx - window);
  const end = Math.min(text.length, idx + query.length + window);
  return `${start > 0 ? "…" : ""}${text.slice(start, idx)}[${text.slice(idx, idx + query.length)}]${text.slice(idx + query.length, end)}${end < text.length ? "…" : ""}`;
}

export function searchMessageFts(db: Database, rawQuery: string, limit = 200): MessageFtsHit[] {
  const query = rawQuery.trim();
  if (!query) return [];
  if (query.length >= 3) {
    const rows = db.prepare(
      "SELECT conversation_id, node_id, message_id, snippet(pc_message_fts, 0, '[', ']', '…', 16) AS snip FROM pc_message_fts WHERE pc_message_fts MATCH ? LIMIT ?",
    ).all(ftsPhrase(query), limit) as Array<{ conversation_id: string; node_id: string; message_id: string; snip: string }>;
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      nodeId: row.node_id,
      messageId: row.message_id,
      snippet: row.snip,
    }));
  }
  // 1-2 chars: LIKE fallback (uses trigram index optimization)
  const rows = db.prepare(
    "SELECT text, conversation_id, node_id, message_id FROM pc_message_fts WHERE text LIKE ? ESCAPE '\\' LIMIT ?",
  ).all(likePattern(query), limit) as Array<{ text: string; conversation_id: string; node_id: string; message_id: string }>;
  return rows.map((row) => ({
    conversationId: row.conversation_id,
    nodeId: row.node_id,
    messageId: row.message_id,
    snippet: manualSnippet(row.text, query),
  }));
}
