// conversations/index.ts — Live SQLite conversation DB and persistence primitives.
// Scope: pc_conversation / pc_message_node read/write, dirty-flag flush, migration bulk insert.
// Does not handle SSE broadcasting or generation flows (those live in server.ts / api / inference-engine).

import { existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { Database } from "bun:sqlite";
import { conversationsDbPath, dataDir } from "../foundation/paths";
import { checkoutConversation, configureWorkingSet, peekConversation, releaseConversation, startWorkingSetSweep } from "./working-set";
import { hasQueuedMessages } from "./message-queue";
import { getConversationMeta } from "./read-queries";
import { generating } from "./generation-state";
import type { Conversation, ConversationListDto, JsonValue, Message, MessageNode, MessageNodeDto, PcConversationRow, PcMessageNodeRow, PcWorkspaceRow } from "../foundation/types";
import { clearAllFts, deleteConversationFts, ensureMessageFtsTable, ftsRowCount, rebuildFtsFromNodeTable, replaceNodeFts } from "./fts";
import { reportError } from "../observability/app-errors";
import { collectPcFileRefs } from "../backup/file-refs";

export const DEFAULT_ASSISTANT_ID = "0950e2dc-9bd5-4801-afa3-aa887aa36b4e";

let conversationsDb: InstanceType<typeof Database> | null = null;

export function getConversationsDb(): InstanceType<typeof Database> | null {
  return conversationsDb;
}

/** Open/create the live conversation DB and schema (idempotent). Called once on startup, returns a long-lived connection. */
export function openConversationsDb(): InstanceType<typeof Database> {
  mkdirSync(dataDir, { recursive: true });
  try {
    conversationsDb = openConversationsDbUnsafe();
    return conversationsDb;
  } catch (err) {
    // Live DB corrupt (antivirus / disk error / non-SQLite file / legacy residue). Do not let DB corruption
    // prevent the server from starting: quarantine the bad file for forensic recovery, clear sidecar files,
    // and rebuild an empty DB. Unmigrated users refill from state.json or pre-sqlite.bak; migrated users
    // start empty and can salvage with sqlite3 .recover (never auto-rollback to a stale .bak).
    console.error("[conv-db] Failed to open/initialize live DB; quarantining corrupt file and rebuilding:", err);
    try {
      if (existsSync(conversationsDbPath)) {
        const corruptPath = `${conversationsDbPath}.corrupt-${Date.now()}`;
        try { renameSync(conversationsDbPath, corruptPath); }
        catch { /* file lock/permission: best-effort, continue clearing sidecars and rebuilding */ }
      }
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${conversationsDbPath}${suffix}`;
        if (existsSync(sidecar)) { try { unlinkSync(sidecar); } catch { /* best-effort */ } }
      }
      conversationsDb = openConversationsDbUnsafe();
      return conversationsDb;
    } catch (err2) {
      console.error("[conv-db] Rebuilding live DB also failed; conversation persistence unavailable", err2);
      throw err2;
    }
  }
}

/** Create tables and indexes (idempotent). Shared between production (openConversationsDbUnsafe) and regression tests
 *  so test schemas never drift from production (audit 2-0: cascade behavior must be verified on real schema). */
export function ensureConversationTables(db: InstanceType<typeof Database>): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pc_conversation (
      id                 TEXT PRIMARY KEY NOT NULL,
      assistant_id       TEXT NOT NULL,
      title              TEXT NOT NULL DEFAULT '',
      system_prompt      TEXT NOT NULL DEFAULT '',
      suggestions        TEXT NOT NULL DEFAULT '[]',
      is_pinned          INTEGER NOT NULL DEFAULT 0,
      create_at          INTEGER NOT NULL,
      update_at          INTEGER NOT NULL,
      mode_injection_ids TEXT NOT NULL DEFAULT '[]',
      lorebook_ids       TEXT NOT NULL DEFAULT '[]',
      workspace_id       TEXT,
      workspace_cwd      TEXT,
      engine_compactions TEXT,
      agent_mode         TEXT NOT NULL DEFAULT 'build'
    );
    CREATE TABLE IF NOT EXISTS pc_message_node (
      id              TEXT PRIMARY KEY NOT NULL,
      conversation_id TEXT NOT NULL,
      node_index      INTEGER NOT NULL,
      messages        TEXT NOT NULL DEFAULT '[]',
      select_index    INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY (conversation_id) REFERENCES pc_conversation(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_pc_msg_node_conv ON pc_message_node(conversation_id);
    -- Group J (Topic 2): covering sort index for paginated listing (assistant filter + pinned/update_at DESC).
    CREATE INDEX IF NOT EXISTS idx_pc_conversation_list ON pc_conversation(assistant_id, is_pinned, update_at, create_at, id);
  `);
}

/** 1.5.0 (matches Android Migration_16_17): deprecate 'clear context' and drop truncate_index column.
 *  Replaced by assistant-level contextMessageLimit + conversation compaction.
 *  One-time DROP on legacy DBs; warn only on failure (column has DEFAULT and is no longer referenced). */
/** Topic 9: add conversation-level injection binding columns to legacy DBs (matches Android mode_injection_ids/lorebook_ids). Idempotent. */
function ensureConversationInjectionColumns(db: InstanceType<typeof Database>): void {
  try {
    const cols = db.prepare("PRAGMA table_info(pc_conversation)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "mode_injection_ids")) {
      db.exec("ALTER TABLE pc_conversation ADD COLUMN mode_injection_ids TEXT NOT NULL DEFAULT '[]'");
    }
    if (!cols.some((c) => c.name === "lorebook_ids")) {
      db.exec("ALTER TABLE pc_conversation ADD COLUMN lorebook_ids TEXT NOT NULL DEFAULT '[]'");
    }
  } catch (err) {
    console.warn("[conv-db] Failed to migrate conversation injection binding columns (will retry on next startup)", err);
  }
}

/** Workspace feature: add workspace ownership columns to legacy DBs. Idempotent, nullable for backward compat
 *  (NULL = chat mode). PC-only; excluded from cross-platform export allowlist (§9.1). */
function ensureConversationWorkspaceColumns(db: InstanceType<typeof Database>): void {
  try {
    const cols = db.prepare("PRAGMA table_info(pc_conversation)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "workspace_id")) {
      db.exec("ALTER TABLE pc_conversation ADD COLUMN workspace_id TEXT");
    }
    if (!cols.some((c) => c.name === "workspace_cwd")) {
      db.exec("ALTER TABLE pc_conversation ADD COLUMN workspace_cwd TEXT");
    }
  } catch (err) {
    console.warn("[conv-db] Failed to migrate conversation workspace columns (will retry on next startup)", err);
  }
}

/** Engine compaction record column (T3 atomic RENAME): engine-neutral column name.
 *  Three-step idempotent migration:
 *    1) engine_compactions exists -> skip;
 *    2) pi_compactions exists without new column -> RENAME COLUMN (atomic);
 *    3) neither exists -> ADD COLUMN engine_compactions.
 *  Nullable for backward compat (NULL = no compaction). Legacy pi_session_file is left unused.
 *  PC-only; excluded from cross-platform export allowlist. Exported for regression tests. */

export function ensureConversationAgentModeColumn(db: InstanceType<typeof Database>): void {
  try {
    const cols = db.prepare("PRAGMA table_info(pc_conversation)").all() as { name: string }[];
    const names = new Set(cols.map((c) => c.name));
    if (names.has("agent_mode")) return;
    db.exec("ALTER TABLE pc_conversation ADD COLUMN agent_mode TEXT NOT NULL DEFAULT 'build'");
  } catch (err) {
    console.warn("[conv-db] Failed to migrate conversation agent_mode column", err);
  }
}

export function ensureConversationEngineCompactionsColumn(db: InstanceType<typeof Database>): void {
  try {
    const cols = db.prepare("PRAGMA table_info(pc_conversation)").all() as { name: string }[];
    const names = new Set(cols.map((c) => c.name));
    if (names.has("engine_compactions")) return; // 1) already has new column
    if (names.has("pi_compactions")) {
      db.exec("ALTER TABLE pc_conversation RENAME COLUMN pi_compactions TO engine_compactions"); // 2) atomic rename
    } else {
      db.exec("ALTER TABLE pc_conversation ADD COLUMN engine_compactions TEXT"); // 3) add fresh column
    }
  } catch (err) {
    console.warn("[conv-db] Failed to migrate engine_compactions column (will retry on next startup)", err);
  }
}

function dropTruncateIndexColumnIfPresent(db: InstanceType<typeof Database>): void {
  try {
    const cols = db.prepare("PRAGMA table_info(pc_conversation)").all() as { name: string }[];
    if (cols.some((c) => c.name === "truncate_index")) {
      db.exec("ALTER TABLE pc_conversation DROP COLUMN truncate_index");
      console.log("[conv-db] Dropped deprecated column pc_conversation.truncate_index (Android Migration_16_17)");
    }
  } catch (err) {
    console.warn("[conv-db] Failed to drop truncate_index column (harmless, will retry on next startup)", err);
  }
}

/** Open DB + PRAGMAs + schema. Ensures handle is closed on error (Windows file locks) so rename succeeds. */
function openConversationsDbUnsafe(): InstanceType<typeof Database> {
  const db = new Database(conversationsDbPath, { create: true, readwrite: true });
  try {
    // WAL: dirty pages go to -wal sidecar without rewriting main DB (incremental writes).
    // synchronous=NORMAL: safe and faster under WAL (no forced fsync per commit).
    // foreign_keys=ON: required for ON DELETE CASCADE on message nodes.
    // busy_timeout: wait on concurrent write contention instead of immediate SQLITE_BUSY.
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    ensureConversationTables(db);
    dropTruncateIndexColumnIfPresent(db);
    ensureConversationInjectionColumns(db);
    ensureConversationWorkspaceColumns(db);
    ensureConversationEngineCompactionsColumn(db);
    ensureConversationAgentModeColumn(db);
    ensureMessageFtsTable(db);
    // FTS self-heal rebuild: rebuild from node table on first upgrade or if index is unexpectedly empty.
    // Idempotent: zero-cost skip when row count > 0.
    try {
      const nodeCount = (db.prepare("SELECT COUNT(*) AS n FROM pc_message_node").get() as { n: number }).n;
      if (nodeCount > 0 && ftsRowCount(db) === 0) {
        const rebuilt = rebuildFtsFromNodeTable(db);
        console.log(`[conv-db] Message FTS index rebuilt: ${rebuilt} nodes`);
      }
    } catch (ftsErr) {
      console.warn("[conv-db] FTS rebuild failed (search degrades to empty results; conversation R/W unaffected):", ftsErr);
    }
    return db;
  } catch (err) {
    try { db.close(); } catch { /* best-effort: handle released on GC */ }
    throw err;
  }
}

// Conversation list order = createAt DESC (matching legacy unshift order).
// DB-first preserves this via ORDER BY create_at DESC, id DESC (same in read-queries.ts).
/** Read all conversation metadata (no node JSON parsing, messages empty). Used by migration/merge paths. */
export function loadConversationMetasFromDb(db: InstanceType<typeof Database>): Conversation[] {
  // SELECT *: also reads legacy pc_conversations.db dumps (Backup 2.0) that lack newer columns;
  // explicit column lists would fail, while missing columns fall back to empty.
  const convRows = db.prepare(
    "SELECT * FROM pc_conversation ORDER BY create_at DESC, id DESC",
  ).all() as PcConversationRow[];
  return convRows.map((row) => ({
    id: row.id,
    assistantId: row.assistant_id,
    systemPrompt: row.system_prompt || null,
    title: row.title ?? "",
    messages: [],
    chatSuggestions: safeParseStringArray(row.suggestions),
    isPinned: row.is_pinned === 1,
    createAt: row.create_at,
    updateAt: row.update_at,
    modeInjectionIds: safeParseStringArray(row.mode_injection_ids ?? "[]"),
    lorebookIds: safeParseStringArray(row.lorebook_ids ?? "[]"),
    workspaceId: row.workspace_id ?? null,
    workspaceCwd: row.workspace_cwd ?? null,
    engineCompactions: safeParseJsonArray(row.engine_compactions),
    agentMode: (row.agent_mode === "plan" ? "plan" : "build") as "build" | "plan",
  }));
}

/** Parse engine_compactions column (JSON array): returns null on empty/corrupt/non-array.
 *  Reused by read-queries.ts for consistent semantics. */
export function safeParseJsonArray(text: string | null | undefined): JsonValue[] | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as JsonValue[]) : null;
  } catch {
    return null;
  }
}

/** Read a single conversation's message tree ordered by node_index (on-demand lazy-load primitive). */
export function loadConversationNodesFromDb(db: InstanceType<typeof Database>, conversationId: string): MessageNode[] {
  const nodeRows = db.prepare(
    "SELECT id, node_index, messages, select_index FROM pc_message_node WHERE conversation_id = ? ORDER BY node_index ASC",
  ).all(conversationId) as PcMessageNodeRow[];
  return nodeRows.map((nr) => ({
    id: nr.id,
    messages: safeParseMessageArray(nr.messages),
    selectIndex: nr.select_index ?? 0,
  }));
}

/** Read all conversations (rows + nodes) into memory as Conversation[].
 *  Used by PC zip restore (full replacement base in backup/import.ts).
 *  Android zip merge uses listAllConversationMetas + per-conversation streaming checkout instead (B1). */
export function loadAllConversationsFromDb(db: InstanceType<typeof Database>): Conversation[] {
  const conversations = loadConversationMetasFromDb(db);
  for (const conv of conversations) conv.messages = loadConversationNodesFromDb(db, conv.id);
  return conversations;
}

/** B1: collect file IDs referenced in message nodes. Pre-filter in SQL with LIKE for '/api/files/'
 *  then extract IDs in JS using the same regex as export, keeping memory proportional to matched rows only. */
export function collectConversationReferencedFileIds(db: InstanceType<typeof Database>, into: Set<number>): void {
  const rows = db
    .prepare("SELECT messages FROM pc_message_node WHERE messages LIKE '%/api/files/%'")
    .all() as { messages: string }[];
  for (const row of rows) collectPcFileRefs(row.messages, into);
}

// ----- DB-first: runtime source of truth = live DB + working set -----
//
// SQLite live DB is the sole persistent authority (sub-ms reads under WAL);
// memory only retains actively used conversation instances via working-set.ts
// (checkout/release refcounting + 4-condition sweep); state.json no longer holds conversations.
// Write path: 200ms throttled dirty-flag flush + full persistConversation reconcile.

/** Working-set loader: reads metadata row + message tree from live DB into a full Conversation. */
function loadConversationForWorkingSet(convId: string): Conversation | undefined {
  if (!conversationsDb) return undefined;
  try {
    const meta = getConversationMeta(conversationsDb, convId);
    if (!meta) return undefined;
    meta.messages = loadConversationNodesFromDb(conversationsDb, convId);
    return meta;
  } catch (err) {
    console.warn("[conv-db] Working set failed to load conversation", convId, err);
    return undefined;
  }
}

/** Whether the conversation has unflushed dirty markers (one of the sweep predicates). */
function hasConvDirtyState(convId: string): boolean {
  if (dirtyConversationIds.has(convId)) return true;
  const prefix = convId + "::";
  for (const key of dirtyNodeKeys) if (key.startsWith(prefix)) return true;
  return false;
}

// Default guards (usable when tests/scripts import directly); bootstrap() injects real SSE client
// predicates via api/sse initSseWiring (avoids index -> sse -> index circular import).
let hasSseClientsGuard: (convId: string) => boolean = () => false;

export function initWorkingSetSseGuard(hasSseClients: (convId: string) => boolean): void {
  hasSseClientsGuard = hasSseClients;
}

// 0-3: wiring and sweep timer are started explicitly by bootstrap(), not as import side effects.
export function initConversationsRuntime(): void {
  configureWorkingSet({
    loadConversation: loadConversationForWorkingSet,
    isGenerating: (convId) => generating.has(convId),
    hasSseClients: (convId) => hasSseClientsGuard(convId),
    hasDirty: hasConvDirtyState,
    // Keep resident while queue is non-empty so sweep doesn't evict between stream end and next dispatch.
    hasQueuedMessages: (convId) => hasQueuedMessages(convId),
  });
  startWorkingSetSweep();
}

/** Title fallback helper: gets parts of the first message in the first node. Reads from working set
 *  if resident, otherwise queries a single DB row without loading or retaining the full tree. */
export function peekFirstMessageParts(convId: string): Message["parts"] {
  const held = peekConversation(convId);
  if (held) return held.messages[0]?.messages[0]?.parts ?? [];
  if (!conversationsDb) return [];
  try {
    const row = conversationsDb.prepare(
      "SELECT messages FROM pc_message_node WHERE conversation_id = ? AND node_index = 0",
    ).get(convId) as { messages: string } | null;
    if (!row) return [];
    return safeParseMessageArray(row.messages)[0]?.parts ?? [];
  } catch {
    return [];
  }
}

function safeParseMessageArray(raw: string): Message[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as Message[]) : [];
  } catch {
    return [];
  }
}
function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

// Audit 2-0 (P0): always use ON CONFLICT DO UPDATE for conversation/node upserts, never INSERT OR REPLACE.
// Under foreign_keys=ON, SQLite's REPLACE performs an implicit DELETE+INSERT that triggers ON DELETE CASCADE
// on pc_message_node, wiping all existing message nodes on every 200ms streaming flush.
const UPSERT_CONVERSATION_SQL =
  "INSERT INTO pc_conversation (id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at, mode_injection_ids, lorebook_ids, workspace_id, workspace_cwd, engine_compactions, agent_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(id) DO UPDATE SET assistant_id = excluded.assistant_id, title = excluded.title, system_prompt = excluded.system_prompt, " +
  "suggestions = excluded.suggestions, is_pinned = excluded.is_pinned, create_at = excluded.create_at, update_at = excluded.update_at, " +
  "mode_injection_ids = excluded.mode_injection_ids, lorebook_ids = excluded.lorebook_ids, workspace_id = excluded.workspace_id, workspace_cwd = excluded.workspace_cwd, " +
  "engine_compactions = excluded.engine_compactions, agent_mode = excluded.agent_mode";

const UPSERT_NODE_SQL =
  "INSERT INTO pc_message_node (id, conversation_id, node_index, messages, select_index) VALUES (?, ?, ?, ?, ?) " +
  "ON CONFLICT(id) DO UPDATE SET conversation_id = excluded.conversation_id, node_index = excluded.node_index, messages = excluded.messages, select_index = excluded.select_index";

/** Upsert a single conversation row (without nodes) into explicit db — shared by prod and tests. */
export function upsertConversationRowInto(db: InstanceType<typeof Database>, conv: Conversation): void {
  db.prepare(UPSERT_CONVERSATION_SQL).run(
    conv.id,
    conv.assistantId || DEFAULT_ASSISTANT_ID,
    conv.title || "",
    conv.systemPrompt ?? "",
    JSON.stringify(conv.chatSuggestions ?? []),
    conv.isPinned ? 1 : 0,
    conv.createAt || Date.now(),
    conv.updateAt || Date.now(),
    JSON.stringify(conv.modeInjectionIds ?? []),
    JSON.stringify(conv.lorebookIds ?? []),
    conv.workspaceId ?? null,
    conv.workspaceCwd ?? null,
    conv.engineCompactions?.length ? JSON.stringify(conv.engineCompactions) : null,
    conv.agentMode || "build",
  );
}

/** Upsert a single conversation row (without nodes). Used for streaming updateAt/title changes and full reconcile. */
export function upsertConversationRow(conv: Conversation): void {
  if (!conversationsDb) throw new Error("conversationsDb not open");
  upsertConversationRowInto(conversationsDb, conv);
}

/** Upsert a single message node row (with optional FTS sync) into explicit db.
 *  syncFts=false (Topic 2 H-c): for streaming dirty flushes — avoids re-indexing partial text every 200ms
 *  (O(N^2) cumulative cost blocking the event loop). Full reconcile at stream end (and stop endpoint)
 *  rebuilds FTS for the conversation. */
export function upsertMessageNodeInto(db: InstanceType<typeof Database>, convId: string, node: MessageNode, nodeIndex: number, syncFts = true): void {
  db.prepare(UPSERT_NODE_SQL).run(
    node.id,
    convId,
    nodeIndex,
    JSON.stringify(node.messages ?? []),
    node.selectIndex ?? 0,
  );
  if (!syncFts) return;
  try { replaceNodeFts(db, convId, node); }
  catch (err) { console.warn("[conv-db] FTS node sync failed", node.id, err); }
}

/** Upsert a single node row. Used on the streaming hot path with caller-supplied nodeIndex. */
export function upsertMessageNode(convId: string, node: MessageNode, nodeIndex: number, syncFts = true): void {
  if (!conversationsDb) throw new Error("conversationsDb not open");
  upsertMessageNodeInto(conversationsDb, convId, node, nodeIndex, syncFts);
}

/**
 * Full reconcile: in a single transaction, upsert conversation row, delete all old nodes, and reinsert in order.
 * Used for non-streaming one-shot changes (rename/pin/edit/fork/import/stream-end).
 */
export function persistConversation(conv: Conversation): void {
  if (!conversationsDb) throw new Error("conversationsDb not open");
  const db = conversationsDb;
  const deleteNodes = db.prepare("DELETE FROM pc_message_node WHERE conversation_id = ?");
  const insertNode = db.prepare(UPSERT_NODE_SQL);
  const txn = db.transaction(() => {
    upsertConversationRow(conv);
    deleteNodes.run(conv.id);
    deleteConversationFts(db, [conv.id]);
    for (let i = 0; i < (conv.messages ?? []).length; i += 1) {
      const node = conv.messages[i];
      if (!node?.id) continue;
      insertNode.run(node.id, conv.id, i, JSON.stringify(node.messages ?? []), node.selectIndex ?? 0);
      replaceNodeFts(db, conv.id, node);
    }
  });
  txn();
}

/** Delete conversation (CASCADE removes its node rows via foreign_keys=ON). */
export function deletePcConversations(ids: string[]): void {
  if (!conversationsDb || ids.length === 0) return;
  const stmt = conversationsDb.prepare("DELETE FROM pc_conversation WHERE id = ?");
  const db = conversationsDb;
  const txn = db.transaction(() => {
    for (const idValue of ids) stmt.run(idValue);
    deleteConversationFts(db, ids);
  });
  txn();
}

/** Total conversation count. Used for migration verification/self-tests. */
export function countPcConversations(db: InstanceType<typeof Database>): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number } | null;
  return row?.n ?? 0;
}

// ----- Streaming dirty markers + throttled flush (live conversation DB only) -----
//
// Streaming hot path marks growing conversation rows and nodes dirty, coalescing over 200ms
// before upserting into the live DB (sub-ms per row under WAL).

const dirtyConversationIds = new Set<string>();
const dirtyNodeKeys = new Set<string>(); // `${convId}::${nodeId}`
let pendingConvFlush: ReturnType<typeof setTimeout> | null = null;
let lastConvFlushMs = 0;
const CONV_FLUSH_INTERVAL_MS = 200;

export function markConversationRowDirty(convId: string): void {
  dirtyConversationIds.add(convId);
}
export function markMessageNodeDirty(convId: string, nodeId: string): void {
  dirtyNodeKeys.add(`${convId}::${nodeId}`);
}

/**
 * Upsert all dirty rows and clear the sets. Resolves nodeIndex from memory; skips if concurrently deleted.
 */
export function flushConvDirty(): void {
  if (!conversationsDb) return;
  lastConvFlushMs = Date.now();
  const convIds = Array.from(dirtyConversationIds);
  dirtyConversationIds.clear();
  const nodeKeys = Array.from(dirtyNodeKeys);
  dirtyNodeKeys.clear();
  for (const convId of convIds) {
    // Dirty markers only come from checked-out conversations; miss means already deleted
    const conv = peekConversation(convId);
    if (!conv) continue;
    try {
      upsertConversationRow(conv);
    } catch (err) {
      console.warn("[conv-db] upsert conversation row failed", convId, err);
    }
  }
  for (const key of nodeKeys) {
    const sep = key.indexOf("::");
    if (sep < 0) continue;
    const convId = key.slice(0, sep);
    const nodeId = key.slice(sep + 2);
    const conv = peekConversation(convId);
    if (!conv) continue; // race: streaming conversation was deleted, do not recreate
    const idx = conv.messages.findIndex((n) => n.id === nodeId);
    if (idx < 0) continue; // node was deleted or replaced
    try {
      // H-c: skip FTS during streaming flush (see upsertMessageNodeInto); stream-end reconcile indexes it.
      upsertMessageNode(convId, conv.messages[idx], idx, false);
    } catch (err) {
      console.warn("[conv-db] upsert message node failed", convId, nodeId, err);
    }
  }
}

/** 200ms throttled coalesce (mirrors scheduleThrottledSaveState, synchronous since single-row upsert is sub-ms). */
export function scheduleThrottledConvFlush(): void {
  const now = Date.now();
  const elapsed = now - lastConvFlushMs;
  if (elapsed >= CONV_FLUSH_INTERVAL_MS) {
    if (pendingConvFlush) {
      clearTimeout(pendingConvFlush);
      pendingConvFlush = null;
    }
    flushConvDirty();
    return;
  }
  if (pendingConvFlush) return;
  pendingConvFlush = setTimeout(() => {
    pendingConvFlush = null;
    flushConvDirty();
  }, CONV_FLUSH_INTERVAL_MS - elapsed);
}

/** Flush immediately and cancel pending timer. Used before shutdown, stream end, or import. */
export function flushConvDirtyNow(): void {
  if (pendingConvFlush) {
    clearTimeout(pendingConvFlush);
    pendingConvFlush = null;
  }
  flushConvDirty();
}

/** Clear dirty sets and pending timer without flushing. Called after aborting streams before import. */
export function clearConvDirtyState(): void {
  if (pendingConvFlush) {
    clearTimeout(pendingConvFlush);
    pendingConvFlush = null;
  }
  dirtyConversationIds.clear();
  dirtyNodeKeys.clear();
}

/**
 * Bulk insert (single transaction) for migrations. Idempotent: explicitly deletes old nodes per conversation
 * before reinserting in order (avoiding INSERT OR REPLACE cascade pitfalls from 2-0 P0).
 */
export function migrateConversationsIntoDb(db: InstanceType<typeof Database>, conversations: Conversation[]): void {
  const upsertConv = db.prepare(UPSERT_CONVERSATION_SQL);
  const deleteNodes = db.prepare("DELETE FROM pc_message_node WHERE conversation_id = ?");
  const insertNode = db.prepare(UPSERT_NODE_SQL);
  const txn = db.transaction(() => {
    for (const conv of conversations) {
      upsertConv.run(
        conv.id,
        conv.assistantId || DEFAULT_ASSISTANT_ID,
        conv.title || "",
        conv.systemPrompt ?? "",
        JSON.stringify(conv.chatSuggestions ?? []),
        conv.isPinned ? 1 : 0,
        conv.createAt || Date.now(),
        conv.updateAt || Date.now(),
        JSON.stringify(conv.modeInjectionIds ?? []),
        JSON.stringify(conv.lorebookIds ?? []),
        conv.workspaceId ?? null,
        conv.workspaceCwd ?? null,
        conv.engineCompactions?.length ? JSON.stringify(conv.engineCompactions) : null,
        conv.agentMode || "build",
      );
      deleteNodes.run(conv.id);
      deleteConversationFts(db, [conv.id]);
      for (let i = 0; i < (conv.messages ?? []).length; i += 1) {
        const node = conv.messages[i];
        if (!node?.id) continue;
        insertNode.run(node.id, conv.id, i, JSON.stringify(node.messages ?? []), node.selectIndex ?? 0);
        replaceNodeFts(db, conv.id, node);
      }
    }
  });
  txn();
}

/** R1-1: batched bulk insert for startup migration. Yields between batches so /api/startup/status
 *  remains responsive; idempotent per conversation if interrupted. */
export async function migrateConversationsIntoDbBatched(
  db: InstanceType<typeof Database>,
  conversations: Conversation[],
  batchSize = 200,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  for (let start = 0; start < conversations.length; start += batchSize) {
    migrateConversationsIntoDb(db, conversations.slice(start, start + batchSize));
    onProgress?.(Math.min(start + batchSize, conversations.length), conversations.length);
    await Bun.sleep(0);
  }
}

/** Backup 2.0: ATTACH-copy live conversation tables into a standalone dump (pc_conversations.db).
 *  Authoritative PC->PC backup carrier, decoupled from Android schema; omits FTS (rebuilt on import).
 *  Returns exported conversation row count, or -1 if live DB is closed.
 *
 *  B6-1a (format 1->2): includes pcdump.pc_workspace so restored workspace_id refs don't dangle.
 *  PC-dump only (never Android rikka_hub.db). Presence-probed on import for format 1 compatibility. */
export function exportPcConversationsDump(targetPath: string): number {
  if (!conversationsDb) return -1;
  const db = conversationsDb;
  if (existsSync(targetPath)) unlinkSync(targetPath);
  const escaped = targetPath.replace(/'/g, "''");
  db.exec(`ATTACH DATABASE '${escaped}' AS pcdump`);
  try {
    db.exec(`
      CREATE TABLE pcdump.pc_dump_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      CREATE TABLE pcdump.pc_conversation (
        id                 TEXT PRIMARY KEY NOT NULL,
        assistant_id       TEXT NOT NULL,
        title              TEXT NOT NULL DEFAULT '',
        system_prompt      TEXT NOT NULL DEFAULT '',
        suggestions        TEXT NOT NULL DEFAULT '[]',
        is_pinned          INTEGER NOT NULL DEFAULT 0,
        create_at          INTEGER NOT NULL,
        update_at          INTEGER NOT NULL,
        mode_injection_ids TEXT NOT NULL DEFAULT '[]',
        lorebook_ids       TEXT NOT NULL DEFAULT '[]',
        workspace_id       TEXT,
        workspace_cwd      TEXT,
        engine_compactions TEXT,
      agent_mode         TEXT NOT NULL DEFAULT 'build'
      );
      CREATE TABLE pcdump.pc_message_node (
        id              TEXT PRIMARY KEY NOT NULL,
        conversation_id TEXT NOT NULL,
        node_index      INTEGER NOT NULL,
        messages        TEXT NOT NULL DEFAULT '[]',
        select_index    INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE pcdump.pc_workspace (
        id                TEXT PRIMARY KEY NOT NULL,
        name              TEXT NOT NULL,
        type              TEXT NOT NULL,
        root              TEXT NOT NULL DEFAULT '',
        permission_preset TEXT NOT NULL,
        trusted_at        INTEGER,
        create_at         INTEGER NOT NULL,
        update_at         INTEGER NOT NULL,
        last_access_at    INTEGER NOT NULL
      );
      INSERT INTO pcdump.pc_dump_meta (key, value) VALUES ('format', '2'), ('exportedAt', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
      INSERT INTO pcdump.pc_conversation SELECT id, assistant_id, title, system_prompt, suggestions, is_pinned, create_at, update_at, mode_injection_ids, lorebook_ids, workspace_id, workspace_cwd, engine_compactions, agent_mode FROM main.pc_conversation;
      INSERT INTO pcdump.pc_message_node SELECT id, conversation_id, node_index, messages, select_index FROM main.pc_message_node;
    `);
    // pc_workspace is lazily created; probe existence so export succeeds with an empty table if unused.
    const hasWorkspaceTable = db.prepare(
      "SELECT name FROM main.sqlite_master WHERE type='table' AND name='pc_workspace'",
    ).get();
    if (hasWorkspaceTable) {
      db.exec("INSERT INTO pcdump.pc_workspace SELECT id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at FROM main.pc_workspace");
    }
    return (db.prepare("SELECT COUNT(*) AS n FROM pcdump.pc_conversation").get() as { n: number }).n;
  } finally {
    db.exec("DETACH DATABASE pcdump");
  }
}

/** Pre-import safety net (P0-1): snapshot non-empty live DB to <db>.pre-import.bak (single rolling copy).
 *  Best-effort; warns without blocking import on failure. */
export function snapshotConversationsDbBeforeImport(): void {
  if (!conversationsDb) return;
  try {
    const count = (conversationsDb.prepare("SELECT COUNT(*) AS n FROM pc_conversation").get() as { n: number }).n;
    if (count === 0) return;
    const bakPath = `${conversationsDbPath}.pre-import.bak`;
    if (existsSync(bakPath)) unlinkSync(bakPath);
    conversationsDb.exec(`VACUUM INTO '${bakPath.replace(/'/g, "''")}'`);
    console.log(`[conv-db] Pre-import snapshot written to ${bakPath} (${count} conversations)`);
  } catch (err) {
    reportError("backup", "warn", "Pre-import conversation DB snapshot failed; continuing import without local rollback point", err, "live_db_snapshot_failed");
  }
}

/** Replace live DB contents with the given conversations: delete all rows (CASCADE nodes) + single-tx insert.
 *  Optional workspaces param (dump format 2) is replaced atomically in the same transaction when provided;
 *  omitted (legacy dump) leaves existing workspaces untouched. */
export function resetConversationsDbTo(conversations: Conversation[], workspaces?: PcWorkspaceRow[]): void {
  if (!conversationsDb) throw new Error("conversationsDb not open");
  const db = conversationsDb;
  const txn = db.transaction(() => {
    db.exec("DELETE FROM pc_conversation");
    clearAllFts(db);
    migrateConversationsIntoDb(db, conversations);
    if (workspaces) {
      db.exec(`CREATE TABLE IF NOT EXISTS pc_workspace (
        id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, root TEXT NOT NULL DEFAULT '',
        permission_preset TEXT NOT NULL, trusted_at INTEGER, create_at INTEGER NOT NULL, update_at INTEGER NOT NULL, last_access_at INTEGER NOT NULL
      )`);
      db.exec("DELETE FROM pc_workspace");
      const ins = db.prepare(
        "INSERT INTO pc_workspace (id, name, type, root, permission_preset, trusted_at, create_at, update_at, last_access_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const w of workspaces) {
        ins.run(w.id, w.name, w.type, w.root, w.permission_preset, w.trusted_at, w.create_at, w.update_at, w.last_access_at);
      }
    }
  });
  txn();
}

/** Run a WAL checkpoint before shutdown to flush -wal data back to the main DB. */
export function checkpointConversationsDb(): void {
  conversationsDb?.exec("PRAGMA wal_checkpoint(TRUNCATE)");
}

/** Get the authoritative conversation instance by id (working set hit or loaded from live DB).
 *  Checkout + immediate release refreshes lastAccess (60s idle grace); paths mutating across await
 *  must hold an explicit checkout/release to prevent sweep eviction and duplicate instances. */
export function getConversation(idValue: string): Conversation | undefined {
  const conversation = checkoutConversation(idValue);
  if (conversation) releaseConversation(idValue);
  return conversation;
}

/** Domain MessageNode -> wire DTO (zero-copy at runtime; sole explicit narrowing point for annotations/usage). */
export function toMessageNodeDtos(nodes: MessageNode[]): MessageNodeDto[] {
  return nodes as unknown as MessageNodeDto[];
}

/** Convert a Conversation into a list-item DTO. */
export function toListDto(conversation: Conversation, isGenerating: boolean): ConversationListDto {
  return {
    id: conversation.id,
    assistantId: conversation.assistantId,
    title: conversation.title,
    isPinned: conversation.isPinned,
    createAt: conversation.createAt,
    updateAt: conversation.updateAt,
    isGenerating,
    workspaceId: conversation.workspaceId ?? null,
  };
}

/** Extract the active message from each node using its current selectIndex. */
export function selectedConversationMessages(conversation: Conversation): Message[] {
  return conversation.messages
    .map((node) => node.messages[node.selectIndex] ?? node.messages[0])
    .filter(Boolean);
}

/** Truncate conversation messages before regeneration:
 * - No messageId: remove trailing ASSISTANT node.
 * - With messageId: if target is USER, keep up to and including that node; if ASSISTANT, keep before it.
 */
export function truncateConversationForRegenerate(conversation: Conversation, messageId?: string): void {
  if (!messageId) {
    const last = conversation.messages[conversation.messages.length - 1];
    if (last?.messages[last.selectIndex]?.role === "ASSISTANT") conversation.messages.pop();
    return;
  }
  const nodeIndex = conversation.messages.findIndex((node) => node.messages.some((msg) => msg.id === messageId));
  if (nodeIndex < 0) return;
  const node = conversation.messages[nodeIndex];
  const msg = node.messages.find((item) => item.id === messageId);
  if (!msg) return;
  if (msg.role === "USER") {
    conversation.messages = conversation.messages.slice(0, nodeIndex + 1);
    return;
  }
  conversation.messages = conversation.messages.slice(0, nodeIndex);
}
