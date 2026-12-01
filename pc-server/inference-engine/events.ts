// inference-engine/events.ts — Generation event stream and tool execution interfaces
// Rule: defines only types and callback contracts, no implementation details from server.ts.

import type { JsonValue, Message, MessageNode, StreamHooks, ToolApprovalState, ToolOutputEntry } from "../foundation/types";

/** Live target for the current generation stream. Steer boundary splits retarget to a new
 *  continuation node, so all consumers (event applier / tool loop hooks / engine bridge) must
 *  read node/message freshly on each use and never cache them in closures.
 *  The orchestrator owns the retargetable GenerationSession; engines only see this read-only view. */
export interface GenerationTarget {
  readonly node: MessageNode;
  readonly message: Message;
}

/** Single event emitted during generation. The orchestrator (generateAnswer) applies these to
 *  messages, persistence, and SSE broadcasts; inference engines do not perform side effects directly. */
export type GenerationEvent =
  | { kind: "text_delta"; text: string }
  | { kind: "reasoning_delta"; text: string; metadata?: Record<string, JsonValue> }
  | { kind: "image_delta"; url: string; metadata?: Record<string, JsonValue> }
  | {
      kind: "tool_call_created";
      toolCallId: string;
      toolName: string;
      input: string;
      approvalState: ToolApprovalState;
      /** Provider signature payload (e.g. Google Interactions function_call step signature). Stored in
       *  tool card metadata, replayed verbatim across turns, and merged additively on rebuild. */
      metadata?: Record<string, JsonValue>;
    }
  | { kind: "tool_input_delta"; toolCallId: string; input: string }
  // Approval escalation sync: cards created mid-stream before args arrive start at auto;
  // once args are complete, if pre-scan resolves pending, the loop emits this to escalate (monotonic).
  | { kind: "tool_approval_updated"; toolCallId: string; approvalState: ToolApprovalState }
  // final distinguishes terminal vs partial updates: partial (bash streaming frames / tool_execution_update)
  // only refreshes output; terminal (default when omitted) records metadata.toolFinishedAt (#59).
  // Pending sentinels (ask_user pause) are non-terminal and marked partial.
  | { kind: "tool_result"; toolCallId: string; output: ToolOutputEntry[]; final?: boolean }
  | { kind: "usage"; usage: Message["usage"] }
  // Engine session status (P5): transient indicators (compacting/retrying). Not persisted, no parts;
  // forwarded via SSE to the UI status bar and cleared when busy=false. Engine-agnostic contract.
  | { kind: "engine_status"; status: EngineStatus }
  // Engine message fidelity (P7): block structure of an assistant engine message. Stored in
  // message annotations (type: "pi-fidelity", idempotently keyed by msg index) for byte-exact
  // DB -> engine context rebuild; produces no parts and is excluded from Android export.
  | { kind: "engine_fidelity"; message: EngineMessageFidelity }
  | { kind: "finished"; content: string; stopReason: string | null }
  | { kind: "error"; error: string }
  | { kind: "abort" };

/** Fidelity block for an engine assistant message (P7). parts merges adjacent deltas, while
 *  blocks preserves exact engine block boundaries (len slices merged text back, sig/redacted
 *  hold thinking replay signatures, toolCallId aligns tool cards). Fully JsonValue-serializable. */
export interface EngineFidelityBlock {
  type: "thinking" | "text" | "toolCall";
  len?: number;
  sig?: string;
  redacted?: boolean;
  toolCallId?: string;
  [key: string]: JsonValue | undefined;
}

/** Fidelity record for one assistant engine message. msg is the 0-based message index within
 *  the turn (grouping key for DB -> engine rebuild). api/provider/model are required metadata
 *  for engine AssistantMessage reconstruction. */
export interface EngineMessageFidelity {
  msg: number;
  api: string;
  provider: string;
  model: string;
  blocks: EngineFidelityBlock[];
}

/** Transient engine status (conversation-level SSE engine-status payload). Engine-agnostic;
 *  pi currently uses compacting/retrying and future engines may extend the phase enum. */
export type EngineStatus =
  | { busy: false }
  | {
      busy: true;
      /** awaiting_approval (Domain 4-1): active while approval is pending so background/unfocused
       *  tabs can surface the wait via the same transient SSE channel (not persisted). */
      phase: "compacting" | "retrying" | "awaiting_approval";
      /** compacting: manual/threshold/overflow; unused for retrying. */
      reason?: string;
      /** retrying: current attempt / max attempts. */
      attempt?: number;
      maxAttempts?: number;
      /** compacting (UI history compaction): chunk progress rendered as "(current/total)". */
      progress?: { current: number; total: number };
      /** Compaction/approval start timestamp (server epoch ms) for elapsed-time display. */
      startedAt?: number;
      /** awaiting_approval: pending tool call ID (for locating approval card / notification). */
      toolCallId?: string;
      /** awaiting_approval: tool name for notification summary (e.g. bash/edit). */
      toolName?: string;
      /** awaiting_approval: one-line summary of the approval target (truncated command/path). */
      summary?: string;
    };

/** Event sink invoked by provider streaming functions as deltas arrive. */
export type GenerationEventSink = (event: GenerationEvent) => void;

/** Tool call descriptor aligned with provider APIs. */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

/** Context passed to tool execution. Carries tracing/memory origin plus workspace execution
 *  context (M1-4): signal from orchestrator (for cancelling bash process trees) and userApproved
 *  (true only on approval-resume path for dangerous command consent, workspace/runtime.ts). */
export interface ToolContext {
  conversationId?: string;
  conversationTitle?: string;
  messageNodeId?: string;
  signal?: AbortSignal;
  userApproved?: boolean;
  /** Partial output callback during execution (bash streaming, M1-5): updates current tool part
   *  output via the node_update keyframe pipeline (100ms pi throttle + 33ms touchStream batching). */
  onToolPartialOutput?: (output: ToolOutputEntry[]) => void;
}

/** Normalized return value of tool execution.
 *  - output: UI parts to display in the conversation.
 *  - fileCreation: descriptors for files to create (e.g. MCP images), persisted by the
 *    orchestrator so tools do not mutate global state.files directly. */
export interface ToolResult {
  output: ToolOutputEntry[];
  /** List of file descriptors to create (e.g. MCP images), persisted by the orchestrator. */
  fileCreations?: Array<{ data: string; mime: string; prefix: string }>;
}

/** Abstraction of the tool execution layer for inference engines to avoid circular imports with server.ts. */
export type ToolExecutor = (toolCall: ToolCall, context?: ToolContext) => Promise<ToolResult>;

/** Event-sink extension for streaming hooks. Engines emit events via sink; the orchestrator
 *  applies them to messages and triggers persistence/SSE; executeTool is injected. */
export type StreamHooksWithSink = StreamHooks & {
  sink?: GenerationEventSink;
  executeTool?: ToolExecutor;
  /** Steering turn boundary (aligned with Codex pending_input): called after a tool batch finishes
   *  and before building the next model request. Orchestrator drains queued steering messages,
   *  persists user nodes, updates the FIFO queue, and returns their texts (empty = no injection).
   *  All side effects stay in the orchestrator. */
  onSteerBoundary?: () => string[];
};

/** Tool dispatch context wrapping executeTool so provider functions need not import executeToolCall. */
export type ToolDispatchContext = ToolContext & { executeTool?: ToolExecutor };
