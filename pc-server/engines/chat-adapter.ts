// engines/chat-adapter.ts — Chat engine adapter (T1 consolidation, zero behavior change)
//
// Wraps existing callProviderStreaming (3-provider streaming + tool loop) into an
// EngineAdapter. matches() always returns true — it is the fallback engine (last in registry)
// used when no earlier engine (e.g. pi) claims the conversation. Core generation stays in
// orchestrator's callProviderStreaming, injected via factory; this file only wraps the contract.

import type { Assistant, Conversation } from "../foundation/types";
import type { ChatRunFn, EngineAdapter } from "./index";

export function createChatAdapter(chatRun: ChatRunFn): EngineAdapter {
  return {
    kind: "chat",
    // Fallback engine: always matches. Registry order ensures it is tried last (resolveEngine takes first match).
    matches(_conversation: Conversation, _assistant: Assistant): boolean {
      return true;
    },
    // Chat engine = pause batch -> approve per card -> re-trigger continuation (resumeApprovedToolParts).
    resumeSemantics: "pause-resume",
    // Tool loop calls onSteerBoundary at tool-round boundaries and final round (inference-engine/tool-loop absorbSteering).
    steering: "boundary",
    run(ctx, sink, signal) {
      return chatRun(ctx, sink, signal);
    },
  };
}
