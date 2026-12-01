// conversations/generation-apply.ts — Single writer mapping GenerationEvent -> message parts
//
// Extracted from generateAnswer's inline applyEvent so the chat engine and pi event bridge
// share identical Message.parts + persistence/SSE semantics.
// Discipline: only mutates the passed target and calls touchStream; never touches global state/DB/SSE directly.

import type { Conversation, JsonValue, StreamHooks } from "../foundation/types";
import type { GenerationEvent, GenerationEventSink, GenerationTarget, StreamHooksWithSink } from "../inference-engine/events";
import { isRecord } from "../foundation/utils";
import { touchStream } from "../api/sse";
import { fillContextLimit } from "../inference-engine/providers";
import { mergeTokenUsage } from "../inference-engine/tool-loop";
import {
  addStreamImage,
  addStreamText,
  appendReasoningDelta,
  finishReasoningParts,
  replaceLoadingReasoningWithTool,
} from "../inference-engine/parts";

/** Live target (conversation + active node/message): read fresh on every event so steer
 *  boundary splits immediately route subsequent events to the new node. */
export interface GenerationApplyTarget extends GenerationTarget {
  readonly conversation: Conversation;
}

/** Create an applier that writes GenerationEvents into the target message with idempotent
 *  tool card updates and monotonic approval transitions. */
export function createGenerationEventApplier(target: GenerationApplyTarget): GenerationEventSink {
  return (event: GenerationEvent) => {
    // Read target fresh on every event so steer splits route output to the new node immediately.
    const { conversation, node, message: currentMessage } = target;
    const streamHooks: StreamHooks = { message: currentMessage, conversation, node };
    switch (event.kind) {
      // Call touchStream after text/reasoning/image deltas (dirty flag + 200ms DB throttle + 33ms SSE throttle).
      case "text_delta":
        addStreamText(streamHooks, event.text);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "reasoning_delta":
        appendReasoningDelta(streamHooks as StreamHooksWithSink, event.text, event.metadata);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "image_delta":
        addStreamImage(streamHooks, event.url, event.metadata);
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_call_created": {
        finishReasoningParts(currentMessage);
        // Idempotent: if a tool card with the same id was already created mid-stream, update its
        // input and approval state monotonically (never overwrite user-decided approved/denied).
        const exists = currentMessage.parts.some(
          (part) => isRecord(part) && part.type === "tool" && part.toolCallId === event.toolCallId,
        );
        if (exists) {
          currentMessage.parts = currentMessage.parts.map((part) => {
            if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
            const current = isRecord(part.approvalState) ? String(part.approvalState.type ?? "") : "";
            return {
              ...part,
              ...(event.input ? { input: event.input } : {}),
              ...(current === "auto" || current === "pending" ? { approvalState: event.approvalState } : {}),
              // Merge signature payloads (e.g. Interactions step signature) on final card update without deleting existing fields.
              ...(event.metadata && Object.keys(event.metadata).length > 0
                ? { metadata: { ...(isRecord(part.metadata) ? part.metadata : {}), ...event.metadata } }
                : {}),
            };
          });
        } else {
          replaceLoadingReasoningWithTool(currentMessage, {
            type: "tool",
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            input: event.input,
            output: [],
            approvalState: event.approvalState,
            // issue #59: Per-tool start timestamp stored in metadata (Android-safe); preserved across idempotent rebuilds.
            metadata: {
              toolStartedAt: new Date().toISOString(),
              ...(event.metadata ?? {}),
            },
          });
        }
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      }
      case "tool_input_delta":
        currentMessage.parts = currentMessage.parts.map((part) => {
          if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
          return { ...part, input: event.input };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_approval_updated":
        // Monotonic approval upgrade (auto/pending -> final); never overwrite approved/denied.
        currentMessage.parts = currentMessage.parts.map((part) => {
          if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
          const current = isRecord(part.approvalState) ? String(part.approvalState.type ?? "") : "";
          if (current !== "auto" && current !== "pending") return part;
          return { ...part, approvalState: event.approvalState };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "tool_result":
        currentMessage.parts = currentMessage.parts.map((part) => {
          if (!isRecord(part) || part.type !== "tool" || part.toolCallId !== event.toolCallId) return part;
          // issue #59: Record per-tool finishedAt on final result (partial frames update output only); never overwrite once set.
          if (event.final === false) return { ...part, output: event.output };
          // Pending sentinels (ask_user / MCP approval) are non-final; timer keeps running until resumed.
          if (event.output.length === 1 && isRecord(event.output[0]) && "pending" in event.output[0]) {
            return { ...part, output: event.output };
          }
          const meta = (isRecord(part.metadata) ? part.metadata : {}) as Record<string, JsonValue>;
          if (meta.toolFinishedAt != null) return { ...part, output: event.output };
          return {
            ...part,
            output: event.output,
            metadata: { ...meta, toolFinishedAt: new Date().toISOString() },
          };
        });
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      case "usage":
        // P1-3: Merge usage across multi-round tool loops so missing fields do not zero out known values.
        currentMessage.usage = mergeTokenUsage(currentMessage.usage, event.usage);
        // P5 stats alignment: backfill contextLimit here so pi path usage gets the denominator too.
        fillContextLimit(currentMessage);
        break;
      case "engine_fidelity": {
        // P7 fidelity annotation: stores engine block structure under annotations (type:"pi-fidelity",
        // stripped on Android export) for lossless DB->pi reconstruction.
        let record = currentMessage.annotations.find(
          (a): a is { type: string; v: number; api: string; provider: string; model: string; messages: JsonValue[] } =>
            isRecord(a) && a.type === "pi-fidelity" && Array.isArray(a.messages),
        );
        if (!record) {
          record = { type: "pi-fidelity", v: 1, api: "", provider: "", model: "", messages: [] };
          currentMessage.annotations.push(record);
        }
        // api/provider/model are constant per round; stored once at record level.
        record.api = event.message.api;
        record.provider = event.message.provider;
        record.model = event.message.model;
        record.messages[event.message.msg] = event.message.blocks as unknown as JsonValue;
        touchStream(streamHooks as StreamHooksWithSink);
        break;
      }
      // engine_status: transient status forwarded straight to SSE by orchestrator sink (not persisted).
      case "engine_status":
        break;
      // finished/error/abort: terminal semantics are handled by generateAnswer / pi runner, not here.
      case "finished":
      case "error":
      case "abort":
        break;
    }
  };
}
