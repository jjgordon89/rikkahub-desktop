// conversations/read-queries.ts — DB-first read-only query primitives (Batch 1)
//
// Design:
// - All functions accept a db handle (no singleton dependency) for standalone unit testing.
// - Returns metadata rows only (no node JSON parsing); pair with loadConversationNodesFromDb when messages are needed.
// - Endpoint filtering/sorting stays in JS where Unicode case-folding matters (SQLite lower()/LIKE is ASCII-only).
// - Returned objects are one-shot snapshots and MUST NOT be mutated (not in working set; mutations are neither persisted nor broadcast).
import type { Database } from "bun:sqlite";
import type { Conversation } from "../foundation/types";
import { safeParseJsonArray } from "./index";

/** Conversation metadata (messages is always empty). Matches Conversation shape to reuse toListDto etc. */
export type ConversationMeta = Conversation;

interface MetaRow {
  id: string;
  assistant_id: string;
  title: string;
  system_prompt: string;
  suggestions: string;
  is_pinned: number;
  create_at: number;
  update_at: number;
  mode_injection_ids: string;
  lorebook_ids: string;
  workspace_id: string | null;
  workspace_cwd: string | null;
  engine_compactions: string | null;
  agent_mode?: string | null;
}

function parseIdArray(raw: string | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function rowToMeta(row: MetaRow): ConversationMeta {
  let chatSuggestions: string[] = [];
  try {
    const parsed = JSON.parse(row.suggestions);
    if (Array.isArray(parsed)) chatSuggestions = parsed.map((v) => String(v));
  } catch { /* tolerate corrupted field as empty */ }
  return {
    id: row.id,
    assistantId: row.assistant_id,
    systemPrompt: row.system_prompt || null,
    title: row.title ?? "",
    messages: [],
    chatSuggestions,
    isPinned: row.is_pinned === 1,
    createAt: row.create_at,
    updateAt: row.update_at,
    modeInjectionIds: parseIdArray(row.mode_injection_ids),
    lorebookIds: parseIdArray(row.lorebook_ids),
    workspaceId: row.workspace_id ?? null,
    workspaceCwd: row.workspace_cwd ?? null,
    engineCompactions: safeParseJsonArray(row.engine_compactions),
    agentMode: (row.agent_mode === "plan" ? "plan" : "build") as "build" | "plan",
  };
}

const META_COLUMNS = "id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at, mode_injection_ids, lorebook_ids, workspace_id, workspace_cwd, engine_compactions, agent_mode";

/**
 * All conversation metadata for an assistant, ORDER BY create_at DESC, id DESC —
 * matches the legacy in-memory array order (unshift on create/fork).
 */
export function listConversationMetas(db: Database, assistantId: string): ConversationMeta[] {
  const rows = db.prepare(
    `SELECT ${META_COLUMNS} FROM pc_conversation WHERE assistant_id = ? ORDER BY create_at DESC, id DESC`,
  ).all(assistantId) as MetaRow[];
  return rows.map(rowToMeta);
}

/** Single conversation metadata (for export/search joins, etc.). */
export function getConversationMeta(db: Database, conversationId: string): ConversationMeta | null {
  const row = db.prepare(
    `SELECT ${META_COLUMNS} FROM pc_conversation WHERE id = ?`,
  ).get(conversationId) as MetaRow | null;
  return row ? rowToMeta(row) : null;
}

/** All conversation metadata across all assistants (for stats/export), same order as listConversationMetas. */
export function listAllConversationMetas(db: Database): ConversationMeta[] {
  const rows = db.prepare(
    `SELECT ${META_COLUMNS} FROM pc_conversation ORDER BY create_at DESC, id DESC`,
  ).all() as MetaRow[];
  return rows.map(rowToMeta);
}

/** Recent conversation metadata for an assistant (for buildRecentChatsPrompt): updateAt DESC, tie-broken by createAt DESC. */
export function recentConversationMetas(db: Database, assistantId: string, excludeId: string | undefined, limit: number): ConversationMeta[] {
  const rows = db.prepare(
    `SELECT ${META_COLUMNS} FROM pc_conversation WHERE assistant_id = ? AND id != ? ORDER BY update_at DESC, create_at DESC, id DESC LIMIT ?`,
  ).all(assistantId, excludeId ?? "", limit) as MetaRow[];
  return rows.map(rowToMeta);
}

/** List display order (J-series): pinned first, updateAt DESC, tie-broken by create_at DESC, id DESC —
 *  element-for-element equivalent to the legacy JS sort pipeline. */
const LIST_ORDER = "ORDER BY is_pinned DESC, update_at DESC, create_at DESC, id DESC";

/**
 * Paginated conversation list (Topic 2 J-series): sorting and pagination run in SQL
 * (via idx_pc_conversation_list), O(page size) regardless of total count. total computes hasMore/nextOffset.
 */
export function pagedConversationMetas(db: Database, assistantId: string, offset: number, limit: number): { items: ConversationMeta[]; total: number } {
  const rows = db.prepare(
    `SELECT ${META_COLUMNS} FROM pc_conversation WHERE assistant_id = ? ${LIST_ORDER} LIMIT ? OFFSET ?`,
  ).all(assistantId, limit, offset) as MetaRow[];
  const total = (db.prepare("SELECT COUNT(*) AS n FROM pc_conversation WHERE assistant_id = ?").get(assistantId) as { n: number }).n;
  return { items: rows.map(rowToMeta), total };
}

export function countConversations(db: Database): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number } | null;
  return row?.n ?? 0;
}

/** Assistant ID -> conversation count referenced by conversations (for data recovery scan).
 *  Ordered by count descending so recovery priority is clear. */
export function countConversationsByAssistant(db: Database): { assistantId: string; count: number }[] {
  const rows = db.prepare(
    "SELECT assistant_id AS assistantId, COUNT(*) AS count FROM pc_conversation GROUP BY assistant_id ORDER BY count DESC",
  ).all() as Array<{ assistantId: string; count: number }>;
  return rows.map((row) => ({ assistantId: row.assistantId, count: row.count }));
}

export function conversationExistsInDb(db: Database, conversationId: string): boolean {
  return db.prepare("SELECT 1 FROM pc_conversation WHERE id = ? LIMIT 1").get(conversationId) !== null;
}
