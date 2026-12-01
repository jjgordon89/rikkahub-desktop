// inference-engine/approval-gate.ts — Rendezvous point for in-flight tool approvals (P3; moved out of pi-engine in T2)
//
// Semantics: run-and-suspend engines (pi) internalize approval inside customTool.execute (§4.4):
// the tool emits a pending card and registers a waiter here; when the user decides via the
// tool-approval API, resolveToolApproval wakes the in-flight execute (approve/deny) while generation
// stays running (unlike the chat engine's pause-and-resume two-phase flow).
//
// Engine-agnostic waiter registry; chat engine pause-resume does not use this table.
// Zero pi imports so api/handlers/conversations.ts can import it cleanly. Does not touch parts/SQLite/SSE.
//
// Lifecycle: waiters unregister immediately on decision/abort; runner calls clearToolApprovalWaiters
// on completion as a leak guard. Orphaned approvals across restarts are absent here (API records status only).

export interface ToolApprovalDecision {
  approved: boolean;
  /** Denial reason (optional in UI; unused when approved). */
  reason?: string;
  /** ask_user answer payload (contract: flat JSON string {"answers":{qid:string}}, tools/ask-user.ts).
   *  Set only for ask_user; undefined for normal approval tools. Chat engine ignores it (reads persisted
   *  approvalState.answer on resume); run-and-suspend engines (pi) deliver it to the in-flight execute. */
  answer?: string;
}

interface Waiter {
  conversationId: string;
  resolve: (decision: ToolApprovalDecision) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

const waiters = new Map<string, Waiter>();

function keyOf(conversationId: string, toolCallId: string): string {
  // \u0000 separator (cannot appear in IDs); escaped so rg does not treat the file as binary.
  return `${conversationId}\u0000${toolCallId}`;
}

/** Register an approval waiter. Resolves on user decision; rejects with AbortError on signal abort
 *  (caller is responsible for marking the card denied before rethrowing, see pi-engine/workspace-tools.ts). */
export function waitForToolApproval(
  conversationId: string,
  toolCallId: string,
  signal?: AbortSignal,
): Promise<ToolApprovalDecision> {
  return new Promise<ToolApprovalDecision>((resolve, reject) => {
    const key = keyOf(conversationId, toolCallId);
    const onAbort = () => {
      waiters.delete(key);
      reject(new DOMException("Generation stopped", "AbortError"));
    };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    // Duplicate key should not happen (toolCallId is unique per execution); if it does,
    // abort the orphaned previous waiter so it never hangs.
    const stale = waiters.get(key);
    if (stale) {
      waiters.delete(key);
      stale.cleanup();
      stale.reject(new DOMException("Superseded by a newer approval wait", "AbortError"));
    }
    if (signal?.aborted) {
      reject(new DOMException("Generation stopped", "AbortError"));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.set(key, {
      conversationId,
      resolve: (decision) => {
        cleanup();
        resolve(decision);
      },
      reject: (err) => {
        cleanup();
        reject(err);
      },
      cleanup,
    });
  });
}

/** Deliver user decision. Returns true if an in-flight waiter was woken (generation is running, API should not resume);
 *  false if no waiter exists (orphaned approval after death/restart; API records status only). */
export function resolveToolApproval(
  conversationId: string,
  toolCallId: string,
  decision: ToolApprovalDecision,
): boolean {
  const key = keyOf(conversationId, toolCallId);
  const waiter = waiters.get(key);
  if (!waiter) return false;
  waiters.delete(key);
  waiter.resolve(decision);
  return true;
}

/** Finalization guard: clear all in-flight waiters for a conversation (normal path already unregisters
 *  on decision/abort; this prevents Promise leaks). */
export function clearToolApprovalWaiters(conversationId: string): void {
  for (const [key, waiter] of waiters) {
    if (waiter.conversationId !== conversationId) continue;
    waiters.delete(key);
    waiter.reject(new DOMException("Generation finished", "AbortError"));
  }
}

/** Test inspection helper. */
export function pendingToolApprovalCount(): number {
  return waiters.size;
}
