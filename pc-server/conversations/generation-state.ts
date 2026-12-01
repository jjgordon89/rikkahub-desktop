// conversations/generation-state.ts — Runtime state for active conversation generations (AbortController registry)
// Separate file: read by both api/sse and orchestration layer, avoiding circular imports.

export const generating = new Map<string, AbortController>();

/** Abort intent (aligned with Codex TurnAbortReason::{Interrupted, Replaced}): whoever aborts declares it, and cleanup uses it
 *  to decide queue fate instead of guessing post-hoc from the registry whether it was replaced or interrupted — that heuristic
 *  flips in async windows like OCR continuations (old stream's catch runs before new stream registers, misclassifying replacement as interruption and freezing the queue).
 *  - interrupted: user explicitly stopped (stop endpoint). Stop intent governs queue: queued messages do not auto-fire, frozen until
 *    explicit resume (Codex on_thread_idle returns directly on Interrupted).
 *  - replaced: superseded by a new write entry point (send/regenerate/edit/compress/generateAnswer invariant).
 *    New stream represents user's intent to continue; queue dispatches normally on completion (like Codex continuing after Completed).
 *  - deleted: conversation deleted. Queue is cleared with the conversation; no dispatch on cleanup. */
export type GenerationAbortReason = "interrupted" | "replaced" | "deleted";

/** Abort signal carrying intent. Extends DOMException (name=AbortError) so existing paths checking name
 *  (fetch reject / reader loop / pi runner) recognize it unchanged; Bun's fetch rejects with signal.reason
 *  directly, preserving subclass identity. */
export class GenerationAborted extends DOMException {
  constructor(readonly reason: GenerationAbortReason) {
    super(`Generation ${reason}`, "AbortError");
  }
}

/** Abort an active generation with declared intent; returns false if none is running. Only aborts, does not touch generating registry —
 *  clearing/replacing the entry is handled by the caller (stop clears it; write entry points overwrite with the new stream). */
export function abortGeneration(conversationId: string, reason: GenerationAbortReason): boolean {
  const controller = generating.get(conversationId);
  if (!controller) return false;
  controller.abort(new GenerationAborted(reason));
  return true;
}

/** Read abort intent from a signal; returns null for aborts not issued by this module (no reason / external AbortError). */
export function abortReasonOf(signal: AbortSignal): GenerationAbortReason | null {
  return signal.reason instanceof GenerationAborted ? signal.reason.reason : null;
}

/** Conversations currently compacting -> start timestamp (epoch ms; server-authoritative; beta feedback: compaction status lost on page switch).
 *  Maintained at start/end of compress endpoint; SSE connect replays engine-status snapshot from it (including
 *  startedAt so elapsed timer stays continuous across reconnects) — engine-status frames are transient (reset on reconnect),
 *  so without this snapshot the status bar would be blank on return, making users think compaction was cancelled (even though
 *  SPA route changes do not abort fetch and compaction finishes normally). */
export const compressing = new Map<string, number>();

/** Domain 4-1 (Topic Interaction Audit 2A): conversations awaiting approval -> {startedAt, toolName, summary}.
 *  Same philosophy as compressing: engine-status frames are transient (reset on reconnect), and pending approvals can span
 *  long page switches/blur; without this registry, SSE reconnect loses the amber "awaiting approval" state and desktop
 *  notifications cannot recover. Maintained by approval-flow.gateToolApproval on enter/exit;
 *  cleared as fallback in generation finally (busy:false). At most one approval card per conversation (sequential),
 *  hence a single value rather than a set. */
export const awaitingApproval = new Map<string, { startedAt: number; toolName?: string; summary?: string }>();
