// pi-engine/event-bridge.ts — Mapping bridge from pi AgentSessionEvent -> GenerationEvent (P2)
//
// Role: pi session is another engine emitting GenerationEvents. This bridge is pure mapping
// (no I/O, persistence, or broadcast), feeding conversations/generation-apply.ts
// which uniformly handles part shapes, touchStream persistence/broadcast, and idempotency.
//
// Mapping dictionary (plan §4.5, aligned with pi AgentEvent and AgentSessionEvent):
//
//   message_update.text_delta      → text_delta
//   message_update.thinking_delta  → reasoning_delta
//   message_update.toolcall_start/delta/end -> tool_call_created (once id/name ready,
//     idempotent) + tool_input_delta (arg deltas) + final tool_call_created (full args)
//   tool_execution_start           -> tool_call_created (fallback idempotent card, approvalState auto)
//   tool_execution_update          -> tool_result (full snapshot replace; single text item
//     hits node-delta's isStreamableToolPart fast path for SSE text_delta)
//   tool_execution_end             -> tool_result (success -> content; failure -> {error} payload,
//     matching chat engine's toolExecutionErrorPayload contract)
//   result.details.workspace       -> first text item's metadata.workspace (P3: structured
//     diff/exitCode from customTools, matching runtime.toToolResult)
//
//   bash_execution_update          -> tool_result (incremental append; only if card not
//     claimed by tool_execution_update, preventing double writes)
//
//   message_end(assistant)         -> engine_fidelity (P7: block structure/signatures, first)
//                                    + usage (pi Usage -> TokenUsage, P5)
//   agent_end                      -> no part ops; final outcome consumed by runner via outcome()
//   compaction_*/auto_retry_*/summarization_retry_* -> transient engine_status (P5)
//   other lifecycle/queue/item events -> no part ops
//
// Regression gate for pi upgrades: exhaustive switch + never assertion fails typecheck
// if pi adds a new event type.

import type { AgentSessionEvent } from "../../pi/packages/coding-agent/src/core/agent-session.ts";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  ImageContent,
  TextContent,
  Usage as PiUsage,
} from "../../pi/packages/ai/src/types.ts";
import type { EngineFidelityBlock, GenerationEvent } from "../inference-engine/events";
import type { JsonValue, ToolOutputEntry } from "../foundation/types";
import { reportError } from "../observability/app-errors";

/** Map pi Usage -> TokenUsage (matching conversations/helpers ensureUsage).
 *  promptTokens includes cache read/write (OpenAI semantics); cachedTokens=cacheRead.
 *  Refined per provider in P5 (plan §6 P5-2). */
export function mapPiUsage(usage: PiUsage): Record<string, JsonValue> {
  const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
  return {
    promptTokens,
    completionTokens: usage.output,
    totalTokens: usage.totalTokens > 0 ? usage.totalTokens : promptTokens + usage.output,
    cachedTokens: usage.cacheRead,
  };
}

/** Map pi tool output (text/image) -> ToolOutputEntry. Raw base64 images are
 *  wrapped as data URLs (frontend ImagePart contract). */
export function mapPiToolContent(content: readonly (TextContent | ImageContent)[]): ToolOutputEntry[] {
  const entries: ToolOutputEntry[] = [];
  for (const item of content) {
    if (item.type === "text") entries.push({ type: "text", text: item.text });
    else if (item.type === "image") entries.push({ type: "image", url: `data:${item.mimeType};base64,${item.data}` });
  }
  return entries;
}

function contentText(content: readonly (TextContent | ImageContent)[]): string {
  return content
    .filter((item): item is TextContent => item.type === "text")
    .map((item) => item.text)
    .join("\n");
}

/** Loose view of pi AgentToolResult; details only recognizes two customTools tags:
 *  {workspace:{tool,details}} (workspace tools -> part metadata) and
 *  {app:{output}} (general tools / MCP bridge -> entries verbatim). */
interface PiToolResultView {
  content?: (TextContent | ImageContent)[];
  details?: unknown;
}

function workspaceMetadataOf(details: unknown): Record<string, JsonValue> | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const workspace = (details as Record<string, unknown>).workspace;
  if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return null;
  return { workspace: workspace as JsonValue };
}

/** Extract {app:{output}} from general-tools: preserves materialized chat-engine output
 *  (realizeToolResult, including /api/files image URLs) directly as part.output
 *  without round-tripping through pi content. */
function appOutputOf(details: unknown): ToolOutputEntry[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const app = (details as Record<string, unknown>).app;
  if (!app || typeof app !== "object" || Array.isArray(app)) return null;
  const output = (app as Record<string, unknown>).output;
  return Array.isArray(output) ? (output as ToolOutputEntry[]) : null;
}

/** Map tool result -> ToolOutputEntry[] (shared by update/end). Metadata attaches to the
 *  first text item (matching runtime.toToolResult), or a synthetic empty text item if needed.
 *
 *  P7 source tag: {app:{output}} tags the first entry with pi:{src:"app"} so DB->pi
 *  reconstruction can distinguish it from verbatim workspace tool content.
 */
export function mapPiToolResult(result: PiToolResultView | undefined): ToolOutputEntry[] {
  const appOutput = appOutputOf(result?.details);
  if (appOutput) {
    const [first, ...rest] = appOutput;
    if (!first || typeof first !== "object") return appOutput;
    const firstRecord = first as Record<string, unknown>;
    const existingMeta =
      firstRecord.metadata && typeof firstRecord.metadata === "object" && !Array.isArray(firstRecord.metadata)
        ? (firstRecord.metadata as Record<string, JsonValue>)
        : {};
    const marked = { ...firstRecord, metadata: { ...existingMeta, pi: { src: "app" } } } as unknown as ToolOutputEntry;
    return [marked, ...rest];
  }
  const entries = result?.content?.length ? mapPiToolContent(result.content) : [];
  const metadata = workspaceMetadataOf(result?.details);
  if (!metadata) return entries;
  const firstText = entries.find(
    (entry): entry is Extract<ToolOutputEntry, { type: "text" }> =>
      typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "text",
  );
  if (firstText) firstText.metadata = metadata;
  else entries.push({ type: "text", text: "", metadata });
  return entries;
}

/** Terminal session outcome observed by the bridge (used by runner to return/throw). */
export interface PiBridgeOutcome {
  /** stopReason of the last assistant message (null if none seen). */
  stopReason: string | null;
  /** Error message when stopReason is error. */
  errorMessage: string | null;
  /** Accumulated visible assistant text (runner return value, replacing chat engine's allContent). */
  text: string;
}

interface ToolCardState {
  /** Whether tool_call_created was already emitted (avoids redundant frames). */
  created: boolean;
  /** Accumulated streaming argument text (toolcall_delta). */
  argsText: string;
  /** Partial output channel: bash_execution_update (delta) or tool_execution_update (snapshot).
   *  Once partial-result appears, bash-delta is disabled for this card (prevents double writes). */
  outputMode: "none" | "bash-delta" | "partial-result";
  /** Accumulated output for the bash-delta channel. */
  bashText: string;
}

/** Stateful mapping bridge: one instance per generation. State only tracks correlation
 *  (card dedup / arg accumulation / output channel arbitration); holds no external resources. */
export function createPiEventBridge() {
  const cards = new Map<string, ToolCardState>();
  /** Streaming tool blocks in message_update: contentIndex -> toolCallId. */
  const streamingToolByIndex = new Map<number, string>();
  /** Currently executing tools (tool_execution_start..end); sole active tool is the target
   *  when bash_execution_update omits id. */
  const executing = new Set<string>();
  const outcome: PiBridgeOutcome = { stopReason: null, errorMessage: null, text: "" };
  /** P7 fidelity: engine message sequence number (incremented per assistant message_end). */
  let engineMessageOrdinal = 0;

  function card(toolCallId: string): ToolCardState {
    let entry = cards.get(toolCallId);
    if (!entry) {
      entry = { created: false, argsText: "", outputMode: "none", bashText: "" };
      cards.set(toolCallId, entry);
    }
    return entry;
  }

  function createCardEvents(toolCallId: string, toolName: string, input: string): GenerationEvent[] {
    const entry = card(toolCallId);
    if (entry.created && !input) return [];
    entry.created = true;
    return [{
      kind: "tool_call_created",
      toolCallId,
      toolName,
      input,
      // P2: tools run in-process with approvalState auto. In P3, customTools.execute drives
      // pending/approved lifecycle directly via sink.
      approvalState: { type: "auto" },
    }];
  }

  /** Streaming assistant message events (message_update.assistantMessageEvent). */
  function handleAssistantStream(ev: AssistantMessageEvent): GenerationEvent[] {
    switch (ev.type) {
      case "text_delta":
        return ev.delta ? [{ kind: "text_delta", text: ev.delta }] : [];
      case "thinking_delta":
        return ev.delta ? [{ kind: "reasoning_delta", text: ev.delta }] : [];
      case "toolcall_start":
      case "toolcall_delta": {
        // partial.content[contentIndex] is the in-progress ToolCall. Create card once id & name
        // are both present; otherwise wait for toolcall_end (never create a card with empty id).
        //
        const partial = ev.partial.content[ev.contentIndex];
        const events: GenerationEvent[] = [];
        if (partial && partial.type === "toolCall" && partial.id && partial.name) {
          const entry = card(partial.id);
          if (!entry.created) {
            streamingToolByIndex.set(ev.contentIndex, partial.id);
            events.push(...createCardEvents(partial.id, partial.name, ""));
          }
          if (ev.type === "toolcall_delta" && ev.delta) {
            entry.argsText += ev.delta;
            events.push({ kind: "tool_input_delta", toolCallId: partial.id, input: entry.argsText });
          }
        }
        return events;
      }
      case "toolcall_end": {
        streamingToolByIndex.delete(ev.contentIndex);
        // Final card creation/update with parsed arguments from pi (idempotent in applier).
        //
        const input = JSON.stringify(ev.toolCall.arguments ?? {});
        const entry = card(ev.toolCall.id);
        entry.created = true;
        return [{
          kind: "tool_call_created",
          toolCallId: ev.toolCall.id,
          toolName: ev.toolCall.name,
          input,
          approvalState: { type: "auto" },
        }];
      }
      // start/end frames emit no part ops: text/reasoning parts are created lazily on first delta,
      // and reasoning closes via addStreamText / finishReasoningParts.
      case "start":
      case "text_start":
      case "text_end":
      case "thinking_start":
      case "thinking_end":
      case "done":
      case "error":
        return [];
    }
  }

  /** P7 fidelity: map assistant content -> block sequence (len splits merged text back;
   *  sig/redacted preserve thinking signatures; toolCallId aligns tool cards).
   *  Conditional spread avoids undefined keys in JSON persistence. */
  function fidelityBlocks(message: AssistantMessage): EngineFidelityBlock[] {
    const blocks: EngineFidelityBlock[] = [];
    for (const item of message.content) {
      if (item.type === "thinking") {
        blocks.push({
          type: "thinking",
          len: item.thinking.length,
          ...(item.thinkingSignature ? { sig: item.thinkingSignature } : {}),
          ...(item.redacted ? { redacted: true } : {}),
        });
      } else if (item.type === "text") {
        blocks.push({ type: "text", len: item.text.length });
      } else if (item.type === "toolCall") {
        blocks.push({ type: "toolCall", toolCallId: item.id });
      }
    }
    return blocks;
  }

  function recordAssistantEnd(message: AssistantMessage): GenerationEvent[] {
    outcome.stopReason = message.stopReason;
    outcome.errorMessage = message.errorMessage ?? null;
    outcome.text = message.content
      .filter((item): item is TextContent => item.type === "text")
      .map((item) => item.text)
      .reduce((sum, text) => (sum ? `${sum}\n${text}` : text), outcome.text);
    // Emit fidelity before usage: fixed order simplifies contract test assertions.
    const events: GenerationEvent[] = [
      {
        kind: "engine_fidelity",
        message: {
          msg: engineMessageOrdinal++,
          api: String(message.api),
          provider: String(message.provider),
          model: message.model,
          blocks: fidelityBlocks(message),
        },
      },
    ];
    if (message.usage) events.push({ kind: "usage", usage: mapPiUsage(message.usage) });
    return events;
  }

  function handle(event: AgentSessionEvent): GenerationEvent[] {
    switch (event.type) {
      case "message_update":
        return event.message.role === "assistant" ? handleAssistantStream(event.assistantMessageEvent) : [];
      case "message_end": {
        // assistant: settle usage & final text. toolResult: handled by tool_execution_end
        // (avoiding double write). user/custom messages: no part ops.
        if (event.message.role === "assistant") return recordAssistantEnd(event.message as AssistantMessage);
        return [];
      }
      case "tool_execution_start": {
        executing.add(event.toolCallId);
        // Fallback idempotent card creation when provider omits streaming toolcall blocks.
        //
        return createCardEvents(event.toolCallId, event.toolName, JSON.stringify(event.args ?? {}));
      }
      case "tool_execution_update": {
        const entry = card(event.toolCallId);
        entry.outputMode = "partial-result";
        const partial = event.partialResult as PiToolResultView | undefined;
        if (!partial?.content?.length) return [];
        // Partial snapshot is non-final: does not set toolFinishedAt (issue #59).
        return [{ kind: "tool_result", toolCallId: event.toolCallId, output: mapPiToolResult(partial), final: false }];
      }
      case "tool_execution_end": {
        executing.delete(event.toolCallId);
        const result = event.result as PiToolResultView | undefined;
        if (event.isError) {
          // Legacy contract: failed tool output is a bare {error} payload without metadata.
          //
          const text = result?.content?.length ? contentText(result.content) : "Tool execution failed";
          return [{ kind: "tool_result", toolCallId: event.toolCallId, output: [{ error: text }] }];
        }
        return [{ kind: "tool_result", toolCallId: event.toolCallId, output: mapPiToolResult(result) }];
      }
      case "bash_execution_update": {
        // Target resolution: explicit id first; otherwise sole executing tool. Drop if ambiguous
        // or already claimed by partial-result (session-level "!" bash has no tool card).
        const targetId = event.id ?? (executing.size === 1 ? [...executing][0] : undefined);
        if (!targetId) return [];
        const entry = card(targetId);
        if (!entry.created || entry.outputMode === "partial-result") return [];
        entry.outputMode = "bash-delta";
        entry.bashText += event.delta;
        // bash delta is non-final: timer keeps running until tool_execution_end.
        return [{ kind: "tool_result", toolCallId: targetId, output: [{ type: "text", text: entry.bashText }], final: false }];
      }
      // Transient engine status (P5): compaction/auto-retry/summary-retry -> engine_status
      // (forwarded to SSE status bar, not persisted). end/finished always emit busy:false.
      case "compaction_start":
        return [{ kind: "engine_status", status: { busy: true, phase: "compacting", reason: event.reason } }];
      case "compaction_end": {
        // Since pi 0.84.2, compaction_end carries errorMessage on failure.
        //
        // Summarization retries emit summarization_retry_*; aborted has errorMessage undefined.
        //
        // Filter by reason: manual compaction already shows a toast via HTTP error path;
        // only report auto compaction (threshold/overflow) failures to the error center.
        //
        //
        if (event.errorMessage && event.reason !== "manual") {
          reportError("pi-engine", "error", "Compaction failed; continuing the conversation may exceed the model context window.", event.errorMessage);
        }
        return [{ kind: "engine_status", status: { busy: false } }];
      }
      case "auto_retry_start":
        return [
          {
            kind: "engine_status",
            status: { busy: true, phase: "retrying", attempt: event.attempt, maxAttempts: event.maxAttempts },
          },
        ];
      case "auto_retry_end":
        return [{ kind: "engine_status", status: { busy: false } }];
      case "summarization_retry_scheduled":
        // Summarization retry: still shown to user as "compacting".
        return [{ kind: "engine_status", status: { busy: true, phase: "compacting" } }];
      case "summarization_retry_finished":
        return [{ kind: "engine_status", status: { busy: false } }];
      // Lifecycle/session state events: no part ops; agent_end is consumed via outcome().
      //
      case "agent_start":
      case "agent_end":
      case "agent_settled":
      case "turn_start":
      case "turn_end":
      case "message_start":
      case "queue_update":
      case "entry_appended":
      case "session_info_changed":
      case "thinking_level_changed":
      case "summarization_retry_attempt_start":
        return [];
      default: {
        // Exhaustiveness check: fails typecheck if pi adds a new event type.
        const unreachable: never = event;
        void unreachable;
        return [];
      }
    }
  }

  /** Steer boundary split: coordinator switched to a new continuation node, so reset
   *  accumulated text (avoids backfilling previous segment) and engine message seq
   *  (pi-fidelity records must be contiguous from 0). */
  
  function beginSegment(): void {
    outcome.text = "";
    engineMessageOrdinal = 0;
  }

  return {
    handle,
    beginSegment,
    outcome: (): PiBridgeOutcome => ({ ...outcome }),
  };
}

export type PiEventBridge = ReturnType<typeof createPiEventBridge>;
