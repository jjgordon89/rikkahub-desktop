// engines/pi-adapter.ts — pi workspace engine adapter (T1)
//
// Wraps runPiWorkspaceGeneration as an EngineAdapter. matches() checks workspaceRuntimeForConversation
// and caches the resolved WorkspaceRuntime in a WeakMap for run()/compact() (with recompute fallback).

import type { Assistant, Conversation } from "../foundation/types";
import { workspaceRuntimeForConversation, type WorkspaceRuntime } from "../workspace/runtime";
import type { EngineAdapter, EngineCompactContext, EngineRunContext, PiCompactFn, PiRunFn } from "./index";

export function createPiAdapter(impl: { run: PiRunFn; compact: PiCompactFn }): EngineAdapter {
  const runtimeByConversation = new WeakMap<Conversation, WorkspaceRuntime>();
  const runtimeFor = (conversation: Conversation): WorkspaceRuntime | null =>
    runtimeByConversation.get(conversation) ?? workspaceRuntimeForConversation(conversation);
  return {
    kind: "pi",
    matches(conversation: Conversation, _assistant: Assistant): boolean {
      const runtime = workspaceRuntimeForConversation(conversation);
      if (!runtime) return false;
      runtimeByConversation.set(conversation, runtime);
      return true;
    },
    // pi engine keeps generation running while individual tool calls wait on approval-gate.
    resumeSemantics: "run-and-suspend",
    // Runner invokes onSteerBoundary on pi turn_end; steering text enters session.steer().
    steering: "boundary",
    run(ctx, sink, signal) {
      const withRuntime: EngineRunContext & { piRuntime: WorkspaceRuntime | null } = {
        ...ctx,
        piRuntime: runtimeFor(ctx.conversation),
      };
      return impl.run(withRuntime, sink, signal);
    },
    // Native pi compaction (session.compact): persists result to engineCompactions.
    compact(ctx, sink, signal) {
      const withRuntime: EngineCompactContext & { piRuntime: WorkspaceRuntime | null } = {
        ...ctx,
        piRuntime: runtimeFor(ctx.conversation),
      };
      return impl.compact(withRuntime, sink, signal);
    },
  };
}
