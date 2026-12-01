// pi-engine/runner.ts — Pi session generation driver (P2 skeleton; P7 unified conversation data).
//
// Each call runs one generation turn: inject model runtime (P1 model-bridge) -> hydrate selected
// SQLite history into in-memory SessionManager (P7 context-encoder, zero jsonl) -> bridge events
// to GenerationEvent sink -> await prompt -> return/throw based on terminal outcome, capturing
// any pi auto-compaction outputs.
//
// Contract matches chat engine streaming: same sink semantics, AbortSignal cancellation, upstream
// errors thrown. SQLite is the sole source of truth (P7); history is enriched with synthetic rows
// (P9); pi built-in tools are disabled (noTools: "builtin") and our workspace/generic tools are
// registered via customTools (P3).

import { createAgentSession } from "../../pi/packages/coding-agent/src/core/sdk.ts";

import type { ToolDefinition } from "../../pi/packages/coding-agent/src/core/extensions/types.ts";
import { SessionManager } from "../../pi/packages/coding-agent/src/core/session-manager.ts";
import type { GenerationEventSink } from "../inference-engine/events";
import type { Message, Model, Provider } from "../foundation/types";
import { piAgentDir } from "../foundation/paths";
import { CodedError } from "../foundation/errors";
import { createPiModelRuntime, mapProviderModelToPi, piThinkingLevelFor, type PiModelLimits } from "./model-bridge";
import { llmLogContextFor, runWithLlmRequestLog } from "./llm-request-log";
import { createPiEventBridge } from "./event-bridge";
import { clearToolApprovalWaiters } from "../inference-engine/approval-gate";
import type { PiSessionResources } from "./resources";
import { seedPiSessionFromHistory, type EngineCompactionRecord } from "./context-encoder";
import { sweepWorkspaceReservedNameArtifacts } from "../workspace/files";
import { reportError } from "../observability/app-errors";

export interface PiGenerationContext {
  /** Effective provider/model (resolved via findModel with providerOverwrite expanded). */
  provider: Provider;
  model: Model;
  /** Model limits (P5: from models.dev / assistant config; falls back to conservative model-bridge defaults).
   *  contextWindow determines pi auto-compaction threshold (contextWindow - reserveTokens). */
  modelLimits?: PiModelLimits;
  /** Assistant reasoning level (translated via piThinkingLevelFor; defaults to medium in tests/smoke). */
  reasoningLevel?: string | null;
  /** Conversation ID (key for approval waiter cleanup; engine context depends only on history). */
  conversationId: string;
  /** Session working directory (absolute path within workspace boundary). */
  cwd: string;
  /** P9: enriched history messages on the selected path (including synthetic reminders/injections
   *  marked in syntheticIds; excludes the current turn's new user input sent via session.prompt). */
  history: Message[];
  /** P9: EnrichResult.syntheticIds passed to encoder (encoded normally, excluded from cut-point
   *  mapping and fallback diagnostics). Required in production; omitted for manual compaction. */
  syntheticIds?: Set<string>;
  /** P7: existing compaction records (parsed from conversation.engineCompactions; encoder uses the latest valid cut). */
  compactions?: EngineCompactionRecord[];
  /** Current turn user input text (documents/OCR already converted via pi-engine/attachments). */
  promptText: string;
  /** Image attachments (pi native prompt images channel, P4). */
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  /** Resource bundle (P4: skills/AGENTS.md/appendSystemPrompt/controlled settings;
   *  production must pass createPiSessionResources; omit only in tests/smoke). */
  resources?: PiSessionResources;
  /** customTools (production: workspace tools + generic tools/MCP bridge; omit for chat-only). */
  tools?: ToolDefinition[];
  /** Generation event sink (production: conversations/generation-apply). */
  sink: GenerationEventSink;
  signal?: AbortSignal;
  /** Steering turn boundary (aligned with Codex pending_input): drains queued mid-generation user messages.
   *  Called synchronously on pi's turn_end (after assistant message and its tools finish); returned texts
   *  are enqueued via session.steer() and drained before the next LLM call. Omit to fall back to FIFO queue. */
  onSteerBoundary?: () => string[];
}

/** DB-side compaction record (returned by runner; orchestrator persists to conversation.engineCompactions).
 *  Engine-neutral (T3). */
export interface CapturedEngineCompaction {
  /** Cut point (first kept verbatim DB message id). null means cut fell in current turn (caller clamps to tail message id). */
  cutMessageId: string | null;
  summary: string;
  tokensBefore: number;
}

export interface PiGenerationResult {
  /** Full visible assistant text (mirrors chat engine allContent: trimmed, placeholder if empty). */
  text: string;
  /** Assistant message IDs that fell back to legacy encoding during hydration (diagnostics). */
  degradedMessageIds: string[];
  stopReason: string | null;
  capturedCompactions: CapturedEngineCompaction[];
}

/** Map newly added compaction entries to DB compaction records via reverse lookup on hydration map. */
function captureRoundCompactions(
  manager: SessionManager,
  seededEntryIds: Set<string>,
  entryIdsByMessageId: Map<string, string[]>,
): CapturedEngineCompaction[] {
  const captured: CapturedEngineCompaction[] = [];
  for (const entry of manager.getEntries()) {
    if (entry.type !== "compaction" || seededEntryIds.has(entry.id)) continue;
    let cutMessageId: string | null = null;
    for (const [messageId, entryIds] of entryIdsByMessageId) {
      if (entryIds.includes(entry.firstKeptEntryId)) {
        cutMessageId = messageId;
        break;
      }
    }
    captured.push({ cutMessageId, summary: entry.summary, tokensBefore: entry.tokensBefore });
  }
  return captured;
}

export async function runPiGeneration(ctx: PiGenerationContext): Promise<PiGenerationResult> {
  if (ctx.signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
  const mapped = mapProviderModelToPi(ctx.provider, ctx.model, ctx.modelLimits, ctx.conversationId);
  if (!mapped.ok) throw new Error(`Model cannot be used in workspace engine: ${mapped.reason}`);
  const { runtime, model } = await createPiModelRuntime(mapped.mapping);

  // Issue 4 (2.0.0 beta): clean up stray Windows reserved device files (e.g. nul) in workspace root before each turn.
  sweepWorkspaceReservedNameArtifacts(ctx.cwd);

  // P7: rebuild engine context from SQLite history on every turn (inMemory, zero file lifecycle).
  const manager = SessionManager.inMemory(ctx.cwd);
  const seeded = seedPiSessionFromHistory({
    manager,
    history: ctx.history,
    model: ctx.model,
    syntheticIds: ctx.syntheticIds,
    compactions: ctx.compactions,
  });
  const seededEntryIds = new Set(manager.getEntries().map((entry) => entry.id));

  const { session } = await createAgentSession({
    cwd: ctx.cwd,
    agentDir: piAgentDir,
    modelRuntime: runtime,
    model,
    sessionManager: manager,
    thinkingLevel: piThinkingLevelFor(ctx.reasoningLevel),
    // "builtin" disables only built-in tools; customTools are all activated via includeAllExtensionTools.
    noTools: "builtin",
    customTools: ctx.tools ?? [],
    // P4 unified resources: controlled ResourceLoader + inMemory SettingsManager (blocks .pi/settings.json injection).
    // Note: resources are already reloaded at assembly time.
    ...(ctx.resources
      ? { resourceLoader: ctx.resources.resourceLoader, settingsManager: ctx.resources.settingsManager }
      : {}),
  });

  // Absorb all steering messages at once (matches chat engine steerBoundary and Codex pending_input).
  session.agent.steeringMode = "all";

  const bridge = createPiEventBridge();
  const unsubscribe = session.subscribe((event) => {
    for (const generationEvent of bridge.handle(event)) ctx.sink(generationEvent);
    // Steering turn boundary: on turn_end (after assistant message and tools complete),
    // enqueue steering messages before agent-loop drains getSteeringMessages, splitting bubbles at the exact injection point.
    if (event.type === "turn_end" && ctx.onSteerBoundary) {
      const texts = ctx.onSteerBoundary();
      if (texts.length === 0) return;
      // Injection starts a new segment: reset bridge tracking for the new assistant bubble.
      bridge.beginSegment();
      for (const text of texts) {
        // steer() only expands "/skill:"-prefixed commands, which chat UX does not emit.
        void session.steer(text).catch(() => {
          // steer() rejected because session was already disposed; report to error center.
          reportError("provider", "info", "Failed to inject follow-up message into workspace session (session may have ended)", undefined, "pi_steer_failed");
        });
      }
    }
  });
  const onAbort = () => {
    void session.abort();
  };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (ctx.signal?.aborted) throw new DOMException("Generation stopped", "AbortError");
    // expandPromptTemplates:false keeps user input verbatim (bypassing pi slash-command interception).
    // runWithLlmRequestLog routes pi SDK LLM fetches into the unified request log pipeline.
    await runWithLlmRequestLog(llmLogContextFor(ctx.provider), () =>
      session.prompt(ctx.promptText, {
        expandPromptTemplates: false,
        ...(ctx.images?.length ? { images: ctx.images } : {}),
      }),
    );
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    session.dispose();
    // Safety cleanup for approval waiters to prevent leaked hanging promises.
    clearToolApprovalWaiters(ctx.conversationId);
  }

  const capturedCompactions = captureRoundCompactions(manager, seededEntryIds, seeded.entryIdsByMessageId);

  const outcome = bridge.outcome();
  // Upstream failure (not user abort) -> throw to caller; user abort -> return partial output.
  if (outcome.stopReason === "error" && !ctx.signal?.aborted) {
    throw new Error(outcome.errorMessage || "Pi engine generation failed (no error details)");
  }
  return {
    text: outcome.text.trim() || "(empty response)",
    degradedMessageIds: seeded.degradedMessageIds,
    stopReason: outcome.stopReason,
    capturedCompactions,
  };
}

// ===== P5: Pi native manual compaction (P7: compaction records stored on conversation) =====

export interface PiCompactionContext {
  provider: Provider;
  model: Model;
  /** Assistant reasoning level (matches PiGenerationContext.reasoningLevel). */
  reasoningLevel?: string | null;
  modelLimits?: PiModelLimits;
  conversationId: string;
  cwd: string;
  /** P7: rebuild pre-compaction engine context from DB history + existing compactions. */
  history: Message[];
  compactions?: EngineCompactionRecord[];
  /** Controlled resources (required in production to keep .pi/settings.json disabled). */
  resources?: PiSessionResources;
  /** User custom instructions (additionalPrompt -> pi compact customInstructions). */
  customInstructions?: string;
  /** Generation event sink (compaction emits engine_status events via the same bridge). */
  sink: GenerationEventSink;
  signal?: AbortSignal;
}

export interface PiCompactionResult {
  summary: string;
  tokensBefore: number;
  /** Pi's estimated token count before/after compaction (nullable; display/logging only). */
  estimatedTokensAfter: number | null;
  /** Cut point for this compaction (null if not found in hydration map; caller clamps to tail message). */
  compaction: CapturedEngineCompaction;
}

/** Keep-recent window for manual compaction (pi chars/4 heuristic; settingsManager compaction.keepRecentTokens).
 *  Lower than pi's 20000 default because chars/4 underestimates CJK tokens by 4-6x; 2000 (~8000 chars)
 *  ensures explicit user /compact requests succeed while retaining recent context + summary.
 *  Auto-compaction keeps pi's default. */
export const MANUAL_COMPACT_KEEP_RECENT_TOKENS = 2000;

/** Map known pi compaction errors to CodedError codes + fallback messages (localized on frontend via i18n). */
const PI_COMPACT_ERRORS: Record<string, { errorCode: string; message: string }> = {
  "Already compacted": {
    errorCode: "compact_already_compacted",
    message: "Engine memory was just compacted; no need to compact again.",
  },
  "Nothing to compact (session too small)": {
    errorCode: "compact_context_too_short",
    message: "Conversation context is too short to compact.",
  },
};

/**
 * Manually compact a workspace conversation via pi native session.compact (P5/P7).
 * Returns compaction summary/cut/tokensBefore for caller to persist to conversation.engineCompactions.
 */
export async function runPiCompaction(ctx: PiCompactionContext): Promise<PiCompactionResult> {
  if (ctx.signal?.aborted) throw new DOMException("Compaction cancelled", "AbortError");
  const mapped = mapProviderModelToPi(ctx.provider, ctx.model, ctx.modelLimits, ctx.conversationId);
  if (!mapped.ok) throw new Error(`Model cannot be used in workspace engine: ${mapped.reason}`);
  const { runtime, model } = await createPiModelRuntime(mapped.mapping);

  const manager = SessionManager.inMemory(ctx.cwd);
  const seeded = seedPiSessionFromHistory({
    manager,
    history: ctx.history,
    model: ctx.model,
    compactions: ctx.compactions,
  });
  const seededEntryIds = new Set(manager.getEntries().map((entry) => entry.id));

  const { session } = await createAgentSession({
    cwd: ctx.cwd,
    agentDir: piAgentDir,
    modelRuntime: runtime,
    model,
    sessionManager: manager,
    // Keep same thinking level as main session for summary quality and consistency.
    thinkingLevel: piThinkingLevelFor(ctx.reasoningLevel),
    noTools: "builtin",
    customTools: [],
    ...(ctx.resources
      ? { resourceLoader: ctx.resources.resourceLoader, settingsManager: ctx.resources.settingsManager }
      : {}),
  });

  const bridge = createPiEventBridge();
  const unsubscribe = session.subscribe((event) => {
    for (const generationEvent of bridge.handle(event)) ctx.sink(generationEvent);
  });
  const onAbort = () => {
    session.abortCompaction();
  };
  ctx.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (ctx.signal?.aborted) throw new DOMException("Compaction cancelled", "AbortError");
    const result = await runWithLlmRequestLog(llmLogContextFor(ctx.provider), () =>
      session.compact(ctx.customInstructions?.trim() || undefined),
    );
    const captured = captureRoundCompactions(manager, seededEntryIds, seeded.entryIdsByMessageId).at(-1);
    if (!captured) {
      // Fail if compact succeeded without producing a new compaction entry.
      throw new Error("Workspace engine compaction completed without producing a compaction entry");
    }
    return {
      summary: result.summary,
      tokensBefore: result.tokensBefore,
      estimatedTokensAfter: result.estimatedTokensAfter ?? null,
      compaction: captured,
    };
  } catch (err) {
    // Normalize cancellation to AbortError (compact throws plain Error("Compaction cancelled")).
    const message = err instanceof Error ? err.message : String(err);
    if (ctx.signal?.aborted || message === "Compaction cancelled") {
      throw new DOMException("Compaction cancelled", "AbortError");
    }
    const known = PI_COMPACT_ERRORS[message];
    if (known) throw new CodedError(known.message, known.errorCode);
    throw new Error(`Workspace engine compaction failed: ${message}`);
  } finally {
    ctx.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    session.dispose();
  }
}
