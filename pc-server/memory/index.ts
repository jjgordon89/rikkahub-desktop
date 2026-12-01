// memory/index.ts — Memory system
// Rule: handles loading, writing, pending confirmation queue, and backup import/export.

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { dateKey, isRecord, textFromParts } from "../foundation/utils";
import { basename } from "node:path";
import { globalMemoryPath, assistantMemoryPath, memoryDir, pendingMemoryPath } from "../foundation/paths";
import { reportError } from "../observability/app-errors";
import { getConversationsDb, peekFirstMessageParts } from "../conversations/index";
import { recentConversationMetas } from "../conversations/read-queries";
import { state } from "../persistence/json-store";
import type {
  AddMemoryInput,
  Assistant,
  AssistantMemory,
  AssistantMemoryFile,
  AssistantMemoryGroup,
  GlobalMemoryFile,
  MemoryEntry,
  MemorySnapshot,
  PendingEntry,
  PendingMemoryFile,
  State,
} from "../foundation/types";

// Mirrors `MemoryRepository.kt:11` in the original RikkaHub project. Keeping the literal
// value identical means a `state.json` produced on one platform can be imported on the
// other without losing the global-scope memory records.
export const GLOBAL_MEMORY_ID = "__global__";

// Pending queue capacity limit (M7). Rejects new entries with 'overflow' when full.
const PENDING_MAX = 100;

export const memoryStore = {
  globalMemories: [] as MemoryEntry[],
  assistantGroups: [] as AssistantMemoryGroup[],
  pending: [] as PendingEntry[],
  nextMemoryId: 1,
  loaded: false,
  // Serialized write queue to prevent concurrent file writes across batch edits, AI writes, and imports.
  writeQueue: Promise.resolve() as Promise<unknown>,

  // ---------- File IO ----------

  /** Read JSON; degrade to fallback on missing/corrupt file without throwing. */
  readFile<T>(filePath: string, fallback: T): T {
    if (!existsSync(filePath)) return fallback;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      return parsed && typeof parsed === "object" ? { ...fallback, ...parsed } as T : fallback;
    } catch (err) {
      // 9-1/6-3: quarantine corrupt file before falling back so persistAll doesn't overwrite original bytes.
      try {
        renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
      } catch { /* quarantine failure does not block fallback */ }
      reportError("persistence", "error", `Memory file is corrupt; quarantined original and fell back to default: ${basename(filePath)}`, err, "memory_corrupt", { file: basename(filePath) });
      return fallback;
    }
  },

  /** Synchronous atomic temp-rename write (startup/migration). 8 retries, matching state.json. */
  writeJsonSync(filePath: string, data: unknown) {
    mkdirSync(memoryDir, { recursive: true });
    const content = JSON.stringify(data, null, 2);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const tempPath = `${filePath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
      try {
        writeFileSync(tempPath, content);
        renameSync(tempPath, filePath);
        return;
      } catch (err) {
        lastError = err;
        try { unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
      }
    }
    reportError("persistence", "error", `Memory write failed after 8 retries; changes not saved: ${basename(filePath)}`, lastError, "memory_write_failed", { file: basename(filePath) });
  },

  /** Async atomic temp-rename write (runtime). Bun.write + fsPromises.rename, 8 retries. */
  async writeJsonAsync(filePath: string, data: unknown) {
    mkdirSync(memoryDir, { recursive: true });
    const content = JSON.stringify(data, null, 2);
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const tempPath = `${filePath}.${process.pid}.${Date.now()}.${attempt}.tmp`;
      try {
        await Bun.write(tempPath, content);
        await fsPromises.rename(tempPath, filePath);
        return;
      } catch (err) {
        lastError = err;
        try { await fsPromises.unlink(tempPath); } catch { /* best-effort cleanup */ }
        await new Promise<void>((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
    reportError("persistence", "error", `Memory write failed after 8 retries; changes not saved: ${basename(filePath)}`, lastError, "memory_write_failed", { file: basename(filePath) });
  },

  /** Enqueue a write task onto the serial queue; swallow rejections so one failure doesn't poison the chain. */
  enqueueWrite(task: () => Promise<unknown>): Promise<unknown> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.catch(() => {});
    return run;
  },

  /** Persist all three files: global (with nextMemoryId) first, then assistant/pending (S1 order).
   *  On crash, recompute derives nextMemoryId from surviving entries so ids are never reused. */
  persistAll(): Promise<unknown> {
    return this.enqueueWrite(async () => {
      await this.writeJsonAsync(globalMemoryPath, {
        version: 1,
        nextMemoryId: this.nextMemoryId,
        memories: this.globalMemories,
      });
      await this.writeJsonAsync(assistantMemoryPath, {
        version: 1,
        assistants: this.assistantGroups,
      });
      await this.writeJsonAsync(pendingMemoryPath, {
        version: 1,
        pending: this.pending,
      });
    });
  },

  // ---------- Startup load & migration ----------

  /** S1 safeguard: nextMemoryId = max(all existing ids) + 1. Never trust persisted counter alone. */
  recomputeNextId() {
    let max = 0;
    for (const m of this.globalMemories) if (m.id > max) max = m.id;
    for (const g of this.assistantGroups) for (const m of g.memories) if (m.id > max) max = m.id;
    this.nextMemoryId = max + 1;
  },

  /** Refresh assistantName snapshots from settings.assistants; deleted assistants use "Unknown Assistant" (M5). */
  refreshAssistantNames(assistants: Assistant[]) {
    const nameById = new Map<string, string>();
    for (const a of assistants) nameById.set(a.id, a.name);
    for (const group of this.assistantGroups) {
      group.assistantName = nameById.get(group.assistantId) ?? "Unknown Assistant";
    }
  },

  /** Load migrated memories from memory/ directory at startup and refresh assistantName snapshots. */
  load(stateObj: State) {
    const gmf = this.readFile(globalMemoryPath, { version: 1, nextMemoryId: 1, memories: [] }) as GlobalMemoryFile;
    this.globalMemories = Array.isArray(gmf.memories) ? gmf.memories : [];
    const amf = this.readFile(assistantMemoryPath, { version: 1, assistants: [] }) as AssistantMemoryFile;
    this.assistantGroups = Array.isArray(amf.assistants) ? amf.assistants : [];
    const pmf = this.readFile(pendingMemoryPath, { version: 1, pending: [] }) as PendingMemoryFile;
    this.pending = Array.isArray(pmf.pending) ? pmf.pending : [];
    this.recomputeNextId();
    this.refreshAssistantNames(stateObj.settings.assistants);
    this.loaded = true;
  },

  /** One-time upgrade migration: move legacy state.memories into memory/ directory synchronously. */
  migrateFromStateMemories(memories: AssistantMemory[], assistants: Assistant[]) {
    this.globalMemories = [];
    this.assistantGroups = [];
    this.pending = [];
    const nameById = new Map<string, string>();
    for (const a of assistants) nameById.set(a.id, a.name);
    const now = Date.now();
    let maxId = 0;
    for (const m of memories) {
      const rawId = String(m.assistantId ?? GLOBAL_MEMORY_ID);
      const assistantId = rawId === "global" ? GLOBAL_MEMORY_ID : rawId;
      const content = String(m.content ?? "").trim();
      if (!content) continue;
      const entry: MemoryEntry = {
        id: Number(m.id) || 1,
        content,
        createdAt: Number(m.createdAt) || now,
        updatedAt: Number(m.updatedAt) || now,
        source: "manual",  // Legacy data has no source; default to manual
      };
      if (entry.id > maxId) maxId = entry.id;
      if (assistantId === GLOBAL_MEMORY_ID) {
        this.globalMemories.push(entry);
      } else {
        let group = this.assistantGroups.find((g: AssistantMemoryGroup) => g.assistantId === assistantId);
        if (!group) {
          group = { assistantId, assistantName: nameById.get(assistantId) ?? "Unknown Assistant", memories: [] };
          this.assistantGroups.push(group);
        }
        group.memories.push(entry);
      }
    }
    this.nextMemoryId = maxId + 1;
    // Synchronously write all three files at startup; writeJsonSync creates the directory.
    this.writeJsonSync(globalMemoryPath, { version: 1, nextMemoryId: this.nextMemoryId, memories: this.globalMemories });
    this.writeJsonSync(assistantMemoryPath, { version: 1, assistants: this.assistantGroups });
    this.writeJsonSync(pendingMemoryPath, { version: 1, pending: [] });
    this.loaded = true;
  },

  // ---------- Reads ----------

  getGlobalMemories(): MemoryEntry[] { return this.globalMemories; },

  getAssistantMemories(assistantId: string): MemoryEntry[] {
    const group = this.assistantGroups.find((g: AssistantMemoryGroup) => g.assistantId === assistantId);
    return group ? group.memories : [];
  },

  getAllAssistantGroups(): AssistantMemoryGroup[] { return this.assistantGroups; },

  getPending(): PendingEntry[] { return this.pending; },

  /** Flatten all memories to the immutable backup contract format (no source; global uses "__global__"). */
  exportFlat(): AssistantMemory[] {
    const flat: AssistantMemory[] = [];
    for (const m of this.globalMemories) {
      flat.push({ id: m.id, assistantId: GLOBAL_MEMORY_ID, content: m.content, createdAt: m.createdAt, updatedAt: m.updatedAt });
    }
    for (const g of this.assistantGroups) {
      for (const m of g.memories) {
        flat.push({ id: m.id, assistantId: g.assistantId, content: m.content, createdAt: m.createdAt, updatedAt: m.updatedAt });
      }
    }
    return flat;
  },

  // ---------- Writes (runtime; global state ready) ----------

  /** Add a memory (S1: increment nextMemoryId in memory before enqueueing persistAll).
   *  Pass persist=false when batching in resolvePending to avoid redundant IO. */
  addMemory(input: AddMemoryInput, persist = true): MemoryEntry {
    const content = String(input.content ?? "").trim();
    if (!content) throw new Error("content is required");
    const now = Date.now();
    const entry: MemoryEntry = {
      id: this.nextMemoryId,
      content,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
      source: input.source ?? "manual",
    };
    this.nextMemoryId += 1;
    if (input.scope === "global") {
      this.globalMemories.push(entry);
    } else {
      const assistantId = String(input.assistantId ?? "");
      if (!assistantId) throw new Error("assistantId is required for assistant-scope memory");
      let group = this.assistantGroups.find((g: AssistantMemoryGroup) => g.assistantId === assistantId);
      if (!group) {
        group = {
          assistantId,
          assistantName: state.settings.assistants.find((a) => a.id === assistantId)?.name ?? "Unknown Assistant",
          memories: [],
        };
        this.assistantGroups.push(group);
      }
      group.memories.push(entry);
    }
    if (persist) void this.persistAll();
    return entry;
  },

  /** Update memory content by globally unique id; refreshes updatedAt and sets source to manual (M2). */
  updateMemory(memoryId: number, content: string): MemoryEntry {
    const trimmed = String(content ?? "").trim();
    if (!trimmed) throw new Error("content is required");
    const entry = this.findEntryById(memoryId);
    if (!entry) throw new Error(`Memory record #${memoryId} not found`);
    entry.content = trimmed;
    entry.updatedAt = Date.now();
    entry.source = "manual";
    void this.persistAll();
    return entry;
  },

  /** Delete memory by globally unique id. Returns whether an entry was found. */
  deleteMemory(memoryId: number): boolean {
    const gbefore = this.globalMemories.length;
    this.globalMemories = this.globalMemories.filter((m: MemoryEntry) => m.id !== memoryId);
    if (this.globalMemories.length < gbefore) {
      void this.persistAll();
      return true;
    }
    for (const group of this.assistantGroups) {
      const before = group.memories.length;
      group.memories = group.memories.filter((m: MemoryEntry) => m.id !== memoryId);
      if (group.memories.length < before) {
        void this.persistAll();
        return true;
      }
    }
    return false;
  },

  /** Delete all memories for an assistant (called on assistant deletion). Returns deleted count. */
  deleteMemoriesByAssistant(assistantId: string): number {
    const idx = this.assistantGroups.findIndex((g: AssistantMemoryGroup) => g.assistantId === assistantId);
    if (idx < 0) return 0;
    const count = this.assistantGroups[idx].memories.length;
    this.assistantGroups.splice(idx, 1);
    if (count > 0) void this.persistAll();
    return count;
  },

  /** Copy all memories from one assistant to another with fresh ids. Returns copied count. */
  copyAssistantMemories(fromAssistantId: string, toAssistantId: string, persist = true): number {
    const source = this.getAssistantMemories(fromAssistantId);
    for (const entry of source) {
      this.addMemory(
        { scope: "assistant", assistantId: toAssistantId, content: entry.content, source: entry.source },
        false,
      );
    }
    if (persist && source.length > 0) void this.persistAll();
    return source.length;
  },

  findEntryById(memoryId: number): MemoryEntry | undefined {
    for (const m of this.globalMemories) if (m.id === memoryId) return m;
    for (const g of this.assistantGroups) for (const m of g.memories) if (m.id === memoryId) return m;
    return undefined;
  },

  // ---------- Backup import ----------

  /** Clear all memories (including pending). Used for replace-mode backup restore. */
  clearAll() {
    this.globalMemories = [];
    this.assistantGroups = [];
    this.pending = [];
    this.nextMemoryId = 1;
  },

  /** Batch import flat memory array.
   *  mode="replace": clearAll then import (PC backup restore).
   *  mode="merge": deduplicate by (assistantId, content) (APP->PC migration).
   *  Reassigns ids in both modes and recomputes nextMemoryId afterward. */
  importFlatMemories(flat: AssistantMemory[], mode: "replace" | "merge") {
    if (mode === "replace") this.clearAll();
    const seen = mode === "merge"
      ? new Set(this.exportFlat().map((m: AssistantMemory) => `${m.assistantId} ${m.content}`))
      : new Set<string>();
    const now = Date.now();
    for (const item of flat) {
      const rawId = String(item.assistantId ?? GLOBAL_MEMORY_ID);
      const assistantId = rawId === "global" ? GLOBAL_MEMORY_ID : rawId;
      const content = String(item.content ?? "").trim();
      if (!content) continue;
      const key = `${assistantId} ${content}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Construct in-memory objects directly to avoid per-item persistAll IO.
      const entry: MemoryEntry = {
        id: this.nextMemoryId,
        content,
        createdAt: Number(item.createdAt) || now,
        updatedAt: Number(item.updatedAt) || now,
        source: "manual",  // Imported memories have no source; default to manual
      };
      this.nextMemoryId += 1;
      if (assistantId === GLOBAL_MEMORY_ID) {
        this.globalMemories.push(entry);
      } else {
        let group = this.assistantGroups.find((g: AssistantMemoryGroup) => g.assistantId === assistantId);
        if (!group) {
          group = {
            assistantId,
            assistantName: state.settings.assistants.find((a) => a.id === assistantId)?.name ?? "Unknown Assistant",
            memories: [],
          };
          this.assistantGroups.push(group);
        }
        group.memories.push(entry);
      }
    }
    this.recomputeNextId();
    void this.persistAll();
  },

  // ---------- Pending confirmation queue (Phase 3) ----------

  /** Enqueue a pending memory. Deduplicates by trimmed content (returns null) and enforces
   *  PENDING_MAX (returns "overflow"). Awaits persistence. */
  async enqueuePending(entry: { conversationId: string; conversationTitle?: string; assistantId: string; assistantName: string; content: string; messageNodeId?: string }): Promise<PendingEntry | "overflow" | null> {
    const content = String(entry.content ?? "").trim();
    if (!content) throw new Error("content is required");
    if (this.pending.some((p: PendingEntry) => p.content.trim() === content)) return null;       // M7 dedup
    if (this.pending.length >= PENDING_MAX) return "overflow";                      // M7 capacity
    const pendingEntry: PendingEntry = {
      pendingId: `p-${crypto.randomUUID()}`,
      conversationId: String(entry.conversationId ?? ""),
      ...(entry.conversationTitle ? { conversationTitle: entry.conversationTitle } : {}),
      assistantId: String(entry.assistantId ?? ""),
      assistantName: String(entry.assistantName ?? ""),
      content,
      proposedAt: Date.now(),
      ...(entry.messageNodeId ? { messageNodeId: entry.messageNodeId } : {}),
    };
    this.pending.push(pendingEntry);
    await this.persistAll();
    return pendingEntry;
  },

  /** Resolve a pending entry (action: "global"|"assistant"|"discard"). Removes from pending;
   *  source is manual if edited by user, else ai (§4.1). */
  async resolvePending(pendingId: string, action: "global" | "assistant" | "discard", contentOverride?: string): Promise<{ resolved: boolean; memory?: MemoryEntry }> {
    const idx = this.pending.findIndex((p: PendingEntry) => p.pendingId === pendingId);
    if (idx < 0) return { resolved: false };
    const entry = this.pending[idx];
    const content = String(contentOverride ?? entry.content).trim();
    this.pending.splice(idx, 1);
    let memory: MemoryEntry | undefined;
    // Pass persist=false to addMemory; single persistAll at the end flushes pending removal + new memory.
    if (action === "global") {
      memory = this.addMemory({ scope: "global", content, source: contentOverride ? "manual" : "ai" }, false);
    } else if (action === "assistant") {
      memory = this.addMemory({
        scope: "assistant",
        assistantId: entry.assistantId,
        content,
        source: contentOverride ? "manual" : "ai",
      }, false);
    }
    // discard: remove pending without writing a memory.
    await this.persistAll();
    return { resolved: true, memory };
  },

  /** Batch-resolve pending entries one by one (no all-or-nothing rollback). */
  async resolvePendingBatch(items: Array<{ pendingId: string; action: "global" | "assistant" | "discard"; content?: string }>): Promise<Array<{ pendingId: string; resolved: boolean }>> {
    const results: Array<{ pendingId: string; resolved: boolean }> = [];
    for (const item of items) {
      const r = await this.resolvePending(item.pendingId, item.action, item.content);
      results.push({ pendingId: item.pendingId, resolved: r.resolved });
    }
    return results;
  },

  /** Full snapshot pushed to UI (includes globalEnabled/writeStrategy from settings). */
  getSnapshot(): MemorySnapshot {
    return {
      globalEnabled: state.settings.memorySettings.globalEnabled,
      writeStrategy: state.settings.memorySettings.writeStrategy,
      globalMemories: this.globalMemories,
      assistantMemories: this.assistantGroups,
      pending: this.pending,
      pendingCount: this.pending.length,
    };
  },

  // ---------- Batch JSON edit (advanced users, §9.3) ----------
  // Validate entry schema and id uniqueness (I4) before persisting; throws on error (HTTP 400).
  validateMemoryEntries(entries: unknown): MemoryEntry[] {
    if (!Array.isArray(entries)) throw new Error("memories must be an array");
    const now = Date.now();
    const seenIds = new Set<number>();
    return entries.map((e, i) => {
      if (!isRecord(e)) throw new Error(`memory[${i}] must be an object`);
      const content = String(e.content ?? "").trim();
      if (!content) throw new Error(`memory[${i}].content is required`);
      const rawId = Number(e.id);
      const finalId = Number.isFinite(rawId) && rawId > 0 ? rawId : i + 1;
      if (seenIds.has(finalId)) throw new Error(`memory[${i}] has duplicate id ${finalId}`);
      seenIds.add(finalId);
      return {
        id: finalId,
        content,
        createdAt: Number(e.createdAt) || now,
        updatedAt: Number(e.updatedAt) || now,
        source: e.source === "ai" ? "ai" : "manual",
      };
    });
  },

  validateAssistantGroups(groups: unknown): AssistantMemoryGroup[] {
    if (!Array.isArray(groups)) throw new Error("assistants must be an array");
    // Enforce cross-group id uniqueness as well.
    const globalSeenIds = new Set<number>();
    return groups.map((g, i) => {
      if (!isRecord(g)) throw new Error(`assistant[${i}] must be an object`);
      const assistantId = String(g.assistantId ?? "").trim();
      if (!assistantId) throw new Error(`assistant[${i}].assistantId is required`);
      const memories = this.validateMemoryEntries(g.memories);
      for (const m of memories) {
        if (globalSeenIds.has(m.id)) throw new Error(`assistant[${i}] has duplicate id ${m.id} across groups`);
        globalSeenIds.add(m.id);
      }
      return {
        assistantId,
        assistantName: String(g.assistantName ?? "Unknown Assistant"),
        memories,
      };
    });
  },

  /** Batch-replace global memories: validate + .bak backup + recompute (S1). */
  replaceGlobalMemories(entries: unknown): void {
    const validated = this.validateMemoryEntries(entries);
    this.writeJsonSync(globalMemoryPath + ".bak", { version: 1, nextMemoryId: this.nextMemoryId, memories: this.globalMemories });
    this.globalMemories = validated;
    this.recomputeNextId();
    void this.persistAll();
  },

  /** Batch-replace assistant memories: validate + backup + recompute + refresh names. */
  replaceAssistantGroups(groups: unknown): void {
    const validated = this.validateAssistantGroups(groups);
    this.writeJsonSync(assistantMemoryPath + ".bak", { version: 1, assistants: this.assistantGroups });
    this.assistantGroups = validated;
    this.refreshAssistantNames(state.settings.assistants);
    this.recomputeNextId();
    void this.persistAll();
  },
};

export function memoriesForAssistant(assistant: Assistant): MemoryEntry[] {
  // Layered injection (1.3.2): assistant layer (assistant.enableMemory) + global layer (memorySettings.globalEnabled).
  // Both layers compose independently and transparently to the model (replaces deprecated useGlobalMemory).
  const assistantMems = assistant.enableMemory ? memoryStore.getAssistantMemories(assistant.id) : [];
  const globalMems = state.settings.memorySettings.globalEnabled
    ? memoryStore.getGlobalMemories()
    : [];
  return [...globalMems, ...assistantMems].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function buildMemoryPrompt(assistant: Assistant) {
  const memories = memoriesForAssistant(assistant).map((memory) => ({ id: memory.id, content: memory.content }));
  if (memories.length === 0) return "";
  return `
**Memories**
These are memories you can reference in future conversations.
${JSON.stringify(memories, null, 2)}
`.trim();
}

export function buildRecentChatsPrompt(assistant: Assistant, currentConversationId?: string) {
  if (!assistant.enableRecentChatsReference) return "";
  // DB-first batch 1: query recent conversations directly from live DB (update_at DESC, create_at DESC).
  const recentDb = getConversationsDb();
  const recent = (recentDb ? recentConversationMetas(recentDb, assistant.id, currentConversationId, 10) : [])
    .map((conversation) => ({
      // Title fallback via peekFirstMessageParts (reads working set if loaded, else single DB row)
      title: conversation.title || textFromParts(peekFirstMessageParts(conversation.id)).slice(0, 40) || "New Conversation",
      last_chat: dateKey(conversation.updateAt),
    }));
  if (recent.length === 0) return "";
  return `
**Recent Chats**
These are some of the user's recent conversations. You can use them to understand user preferences:
${JSON.stringify(recent, null, 2)}
`.trim();
}
