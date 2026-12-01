// conversations/working-set.ts — Single authoritative conversation instance registry (DB-first batch 2)
//
// Prevents split-brain in-memory instances for the same conversation: as long as any caller holds
// an instance, checkout(id) always returns that exact same object.
//
// Residency predicates (all 4 required for sweep):
//   refs === 0          — no active request scope holding it (refs > 0 during long awaits)
//   !isGenerating(id)   — not currently streaming
//   !hasSseClients(id)  — no open conversation SSE stream
//   !hasDirty(id)       — no unflushed dirty flag
// Plus lastAccess older than IDLE_GRACE_MS (avoids reload on quick reopen).
//
// All dependencies injected via configureWorkingSet: loader and predicates. Zero module imports -> no cycles.
import type { Conversation } from "../foundation/types";

interface WorkingSetEntry {
  conv: Conversation;
  refs: number;
  lastAccess: number;
}

export interface WorkingSetGuards {
  /** Load full conversation (including message tree) from persistence, or undefined if missing. */
  loadConversation: (conversationId: string) => Conversation | undefined;
  isGenerating: (conversationId: string) => boolean;
  hasSseClients: (conversationId: string) => boolean;
  hasDirty: (conversationId: string) => boolean;
  /** Has queued outgoing messages — prevents eviction in the gap between current stream end
   *  and next dispatch when refs/generating may both be 0. Defaults to false. */
  hasQueuedMessages?: (conversationId: string) => boolean;
}

const IDLE_GRACE_MS = 60_000;
export const WORKING_SET_SWEEP_INTERVAL_MS = 30_000;

const entries = new Map<string, WorkingSetEntry>();
let guards: WorkingSetGuards | null = null;

export function configureWorkingSet(next: WorkingSetGuards): void {
  guards = next;
}

/** Check out (or load) a conversation instance and increment refcount. Must pair with releaseConversation in try/finally. */
export function checkoutConversation(conversationId: string): Conversation | undefined {
  if (!guards) throw new Error("working set not configured");
  const existing = entries.get(conversationId);
  if (existing) {
    existing.refs += 1;
    existing.lastAccess = Date.now();
    return existing.conv;
  }
  const conv = guards.loadConversation(conversationId);
  if (!conv) return undefined;
  entries.set(conversationId, { conv, refs: 1, lastAccess: Date.now() });
  return conv;
}

/** Release one reference. Do not call if checkout returned undefined. */
export function releaseConversation(conversationId: string): void {
  const entry = entries.get(conversationId);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  entry.lastAccess = Date.now();
}

/** Register a newly created/forked/imported conversation directly so checkout won't load stale DB data. Starts at refs=0. */
export function registerConversation(conv: Conversation): void {
  const existing = entries.get(conv.id);
  if (existing) {
    // Re-registering same id (import overwrite): replace instance while defensively preserving refs.
    existing.conv = conv;
    existing.lastAccess = Date.now();
    return;
  }
  entries.set(conv.id, { conv, refs: 0, lastAccess: Date.now() });
}

/** Lookup registry only without loading or incrementing refs (used by flushConvDirty). */
export function peekConversation(conversationId: string): Conversation | undefined {
  return entries.get(conversationId)?.conv;
}

/** Remove entry on conversation deletion or import invalidation. */
export function removeConversations(ids: Iterable<string>): void {
  for (const idValue of ids) entries.delete(idValue);
}

/** Invalidate all entries on import finalize. */
export function clearWorkingSet(): void {
  entries.clear();
}

/** Iterate currently resident instances (e.g. shutdown flush). */
export function workingSetIds(): string[] {
  return Array.from(entries.keys());
}

export function workingSetSize(): number {
  return entries.size;
}

/** Run one sweep pass and return evicted count. See file header for conditions. */
export function sweepWorkingSet(now = Date.now()): number {
  if (!guards) return 0;
  let removed = 0;
  for (const [conversationId, entry] of entries) {
    if (entry.refs > 0) continue;
    if (guards.isGenerating(conversationId)) continue;
    if (guards.hasSseClients(conversationId)) continue;
    if (guards.hasDirty(conversationId)) continue;
    if (guards.hasQueuedMessages?.(conversationId)) continue;
    if (now - entry.lastAccess <= IDLE_GRACE_MS) continue;
    entries.delete(conversationId);
    removed += 1;
  }
  return removed;
}

let sweepTimer: ReturnType<typeof setInterval> | null = null;

export function startWorkingSetSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => sweepWorkingSet(), WORKING_SET_SWEEP_INTERVAL_MS);
  // Bun/Node: unref timer so it does not keep the process alive
  if (typeof sweepTimer === "object" && "unref" in sweepTimer) sweepTimer.unref();
}

export function stopWorkingSetSweep(): void {
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
}
