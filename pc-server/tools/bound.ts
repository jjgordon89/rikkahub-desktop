// tools/bound.ts — Tool aggregator bound to current global state (binds pure functions in definitions to runtime settings)
// Rule: pure move from server.ts (phase 5.3d), behavior unchanged. Excluded from tools/index.ts barrel (name collides with core).

import type { Assistant, Model } from "../foundation/types";
import { shouldUseExternalWebSearch } from "../inference-engine/message-builder";
import { state } from "../persistence/json-store";
import {
  openAiLocalTools as openAiLocalToolsCore,
  openAiMcpTools as openAiMcpToolsCore,
  openAiSearchTools as openAiSearchToolsCore,
  openAiSkillTools as openAiSkillToolsCore,
} from "./definitions";
import { listSkills } from "./skills";
import { openAiSubAgentTools } from "./subagent-tools";
import { openAiAutomationTools } from "./automation-tools";
import { openAiBrowserTools } from "./browser-tools";
import { openAiSshTools } from "./ssh-tools";
import { openAiTelegramTools } from "./telegram-tools";
import { SubAgentToolPolicies } from "../subagents/policy";

/** Sole injection source for external search_web. Includes double-search guard: when the model
 *  declares built-in search (server-side googleSearch/web_search), external search yields — decided
 *  by single-source predicate shouldUseExternalWebSearch (matching Android), shared by chat/pi/future engines.
 *  Omitting model assumes no built-in search (pi engine does not use built-in search), keeping global-toggle-only behavior. */
export function openAiSearchTools(model?: Model | null) {
  return openAiSearchToolsCore(shouldUseExternalWebSearch(state.settings.enableWebSearch, model));
}

export function openAiSkillTools(assistant: Assistant) {
  return openAiSkillToolsCore(assistant, listSkills);
}

export function openAiLocalTools(assistant: Assistant) {
  return openAiLocalToolsCore(assistant, state.settings.memorySettings);
}

export function openAiMcpTools(assistant: Assistant) {
  return openAiMcpToolsCore(assistant, state.settings.mcpServers);
}

/** Complete conversation-level function tools (M1-4): sole aggregation entry point for all four
 *  assembly sites (orchestrator x4 + conversation-encoding), eliminating repeated spreads.
 *  P6 retired: conditional workspace tool mounting removed — generation routing and the old mount
 *  check both used workspaceRuntimeForConversation; when workspace is available, pi session owns
 *  the tools (pi-engine/workspace-tools), and when unavailable the old mount returned empty.
 *  model is used for the double-search guard (see openAiSearchTools): callers at chat engine assembly
 *  sites have picked.model/modelItem and should pass it; omitting falls back to global-toggle-only. */
export function openAiSubAgents() {
  return openAiSubAgentTools();
}

export function conversationFunctionTools(
  assistant: Assistant,
  model?: Model | null,
  conversationId?: string | null,
) {
  const tools = [
    ...openAiSearchTools(model),
    ...openAiLocalTools(assistant),
    ...openAiSkillTools(assistant),
    ...openAiMcpTools(assistant),
    ...openAiSubAgents(),
    ...openAiAutomationTools(),
    ...openAiBrowserTools(),
    ...openAiSshTools(),
    ...openAiTelegramTools(),
  ];
  if (conversationId && SubAgentToolPolicies.isSubAgent(conversationId)) {
    return SubAgentToolPolicies.filter(conversationId, tools, (t) => t.function.name);
  }
  return tools;
}
