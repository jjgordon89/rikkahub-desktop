import { PLAN_MODE_SYSTEM_PROMPT } from "../agents/agent-mode";
// pi-engine/resources.ts — pi session resource assembly (P4)
//
// Unified resource assembly for each pi session:
// - Skills: single skill store pc-data/skills/ via additionalSkillPaths + noSkills:true to block pi defaults;
//   skillsOverride applies assistant.enabledSkills allowlist and filters project-scoped skills.
// - Settings: SettingsManager.inMemory + projectTrusted:false (zero file I/O, blocks untrusted .pi/SYSTEM.md).
// - AGENTS.md: global pc-data/AGENTS.md injected as virtual file first, followed by lexically bounded project files.
// - Persona + memory: single appendSystemPrompt slot, frozen per conversation for prefix cache stability.
// - Extensions / prompt templates / themes: disabled in v1.
//
// Freezing discipline: appendSystemPrompt must be byte-stable within a conversation.
// - Persona: frozen by conversation + assistant + raw template fingerprint (re-renders only if edited).
// - Memory / recent conversations: reuses chat engine's frozenContextBlocks.
// - Search guidance / instructions: stable unless settings change.

import { mkdirSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { DefaultResourceLoader } from "../../pi/packages/coding-agent/src/core/resource-loader.ts";
import { SettingsManager } from "../../pi/packages/coding-agent/src/core/settings-manager.ts";
import type { Assistant, Conversation, Model } from "../foundation/types";
import { getStringArray, renderTemplate } from "../foundation/utils";
import { piAgentDir, skillsDir, globalAgentsPath } from "../foundation/paths";
import { readGlobalAgentsFile } from "../agents/global-agents";
import { frozenContextBlocks } from "../inference-engine/context-snapshots";
import { PI_THINKING_BUDGETS } from "./model-bridge";
import { templateVariables } from "../inference-engine/message-enrichment";
import { buildSearchContext } from "../search";
import { reportError } from "../observability/app-errors";
import { SubAgentToolPolicies, DEFAULT_SUBAGENT_SYSTEM_PROMPT } from "../subagents/policy";

export interface PiSessionResources {
  resourceLoader: DefaultResourceLoader;
  settingsManager: SettingsManager;
}

// ---- Frozen persona snapshots (LRU, same pattern as inference-engine/context-snapshots) ----

const MAX_SNAPSHOTS = 200;
const personaSnapshots = new Map<string, string>();

/** Effective raw system prompt: conversation-level systemPrompt (if allowed) else assistant prompt.
 *  Subagents have isolated context and never inherit the parent assistant's full system prompt. */
function personaSource(conversation: Conversation, assistant: Assistant): string {
  if (SubAgentToolPolicies.isSubAgent(conversation.id)) {
    const custom = String(conversation.systemPrompt ?? "").trim();
    return custom || DEFAULT_SUBAGENT_SYSTEM_PROMPT;
  }
  const conversationPrompt = assistant.allowConversationSystemPrompt
    ? String(conversation.systemPrompt ?? "").trim()
    : "";
  return conversationPrompt || assistant.systemPrompt.trim();
}

function frozenPersona(conversation: Conversation, assistant: Assistant, model: Model): string {
  const source = personaSource(conversation, assistant);
  if (!source) return "";
  const key = `${conversation.id}|${assistant.id}|${Bun.hash(source).toString(16)}`;
  const hit = personaSnapshots.get(key);
  if (hit !== undefined) {
    personaSnapshots.delete(key);
    personaSnapshots.set(key, hit);
    return hit;
  }
  const rendered = renderTemplate(source, templateVariables("", "system", assistant, model));
  personaSnapshots.set(key, rendered);
  if (personaSnapshots.size > MAX_SNAPSHOTS) {
    const oldest = personaSnapshots.keys().next().value;
    if (oldest !== undefined) personaSnapshots.delete(oldest);
  }
  return rendered;
}

/** For unit test isolation. */
export function invalidatePiPersonaSnapshots(): void {
  personaSnapshots.clear();
}

// ---- appendSystemPrompt assembly ----

/** Skill installation path guidance + tool approval disclosure. */
function stableGuidanceLines(): string {
  const dir = skillsDir.replace(/\\/g, "/");
  return [
    `To install a new skill for the user, create \`${dir}/<skill-name>/SKILL.md\` (with name and description frontmatter). It becomes available once enabled in the app settings.`,
    "Some tool calls require explicit user approval before they run. A denied call returns an error with the reason — respect the decision and adjust your approach instead of retrying the same call.",
  ].join("\n");
}

/** Ordered appendSystemPrompt entries for pi (joined with \n\n after engine Guidelines, before <project_context>).
 *  Byte-stable within a conversation. Exported for freeze-stability tests. */
export function buildPiAppendSystemPrompt(
  conversation: Conversation,
  assistant: Assistant,
  model: Model,
  extra?: string[],
): string[] {
  const isSubAgent = SubAgentToolPolicies.isSubAgent(conversation.id);
  const permitsMemory = isSubAgent
    ? (SubAgentToolPolicies.permits(conversation.id, "memory_tool") || SubAgentToolPolicies.permits(conversation.id, "save_memory"))
    : true;

  const [memoryBlock, recentChatsBlock] = frozenContextBlocks(assistant, conversation.id);
  return [
    frozenPersona(conversation, assistant, model),
    isSubAgent ? "" : buildSearchContext(),
    isSubAgent ? "" : (conversation.agentMode === "plan" ? PLAN_MODE_SYSTEM_PROMPT : ""),
    permitsMemory ? memoryBlock : "",
    isSubAgent ? "" : recentChatsBlock,
    ...(isSubAgent ? [] : (extra ?? [])),
    isSubAgent ? "" : stableGuidanceLines(),
  ].filter(Boolean);
}

// ---- Boundary filtering ----

/** Lexical subtree check (case-insensitive on Windows). Lexical check suffices for prompt-layer AGENTS.md filtering. */
function isWithinRoot(path: string, root: string): boolean {
  const cmp = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);
  const target = cmp(resolve(path));
  const rootCmp = cmp(resolve(root));
  return target === rootCmp || target.startsWith(rootCmp.endsWith(sep) ? rootCmp : rootCmp + sep);
}

// ---- Diagnostics reporting (deduplicated by content across reloads) ----

const reportedDiagnostics = new Set<string>();

/** Call when skill toggles or paths change so diagnostics are re-evaluated. */
export function invalidateReportedSkillDiagnostics(): void {
  reportedDiagnostics.clear();
}

// ---- Assembly entry point ----

/** Assembled once per generation turn (matching createAgentSession). Skill list and AGENTS.md
 *  are snapshotted at reload time; mid-session changes take effect next turn. */
export async function createPiSessionResources(options: {
  conversation: Conversation;
  assistant: Assistant;
  model: Model;
  /** Session working directory (pi cwd, starting point for AGENTS.md ancestor walk). */
  cwd: string;
  /** Workspace boundary root (filter boundary for AGENTS.md). */
  root: string;
  /** System-position lorebook/mode injections (before/after_system_prompt), appended after persona/memory. */
  extraAppendSystemPrompt?: string[];
  /** Optional keepRecentTokens override (pi chars/4 estimate). Manual compaction passes
   *  MANUAL_COMPACT_KEEP_RECENT_TOKENS; omitted defaults to pi's 20000. */
  compactionKeepRecentTokens?: number;
}): Promise<PiSessionResources> {
  const { conversation, assistant, model, cwd, root, extraAppendSystemPrompt, compactionKeepRecentTokens } = options;
  // inMemory: zero file I/O; projectTrusted:false gates .pi/SYSTEM.md discovery.
  // Auto-compaction enabled explicitly; thinkingBudgets match chat engine via model-bridge.
  const settingsManager = SettingsManager.inMemory(
    {
      compaction: {
        enabled: true,
        ...(compactionKeepRecentTokens != null ? { keepRecentTokens: compactionKeepRecentTokens } : {}),
      },
      thinkingBudgets: { ...PI_THINKING_BUDGETS },
    },
    { projectTrusted: false },
  );
  const enabledSkills = new Set(getStringArray(assistant.enabledSkills));
  // Ensure skills directory exists so pi reload does not warn 'path does not exist' on cold start.
  mkdirSync(skillsDir, { recursive: true });

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: piAgentDir,
    settingsManager,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    noSkills: true,
    additionalSkillPaths: [skillsDir],
    skillsOverride: ({ skills, diagnostics }) => ({
      skills: skills.filter((skill) => skill.sourceInfo?.scope !== "project" && enabledSkills.has(skill.name)),
      diagnostics,
    }),
    agentsFilesOverride: ({ agentsFiles }) => {
      // Project layer: lexical boundary filter (excludes files outside workspace root).
      const project = agentsFiles.filter((file) => isAbsolute(file.path) && isWithinRoot(file.path, root));
      // Global layer: inject virtual file first via pi's native <project_instructions> pipeline.
      const globalFile = readGlobalAgentsFile();
      return {
        agentsFiles: globalFile.exists
          ? [{ path: globalAgentsPath, content: globalFile.content }, ...project]
          : project,
      };
    },
    appendSystemPrompt: buildPiAppendSystemPrompt(conversation, assistant, model, extraAppendSystemPrompt),
  });
  // SDK only calls reload() on self-created loaders; external loaders must reload explicitly.
  await resourceLoader.reload();

  // Record pi skill-loading diagnostics as warnings in the error center.
  for (const diagnostic of resourceLoader.getSkills().diagnostics) {
    const key = `${diagnostic.path ?? ""}|${diagnostic.message}`;
    if (reportedDiagnostics.has(key)) continue;
    reportedDiagnostics.add(key);
    reportError(
      "pi-engine",
      "warn",
      `Skill resource diagnostic: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}`,
      undefined,
      "pi_skill_diagnostic",
      { path: diagnostic.path ?? "", message: diagnostic.message },
    );
  }

  return { resourceLoader, settingsManager };
}
