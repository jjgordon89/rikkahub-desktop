// agents/agent-mode.ts — Conversation agent mode (BUILD vs PLAN state machine)
// Aligned with Android rikkahub-agent:
// - PLAN: read-only inspection; mutating/execution tools are locked until propose_plan is approved.
// - BUILD: full tool access for implementation tasks.
// Users switch via /plan and /build, or automatically to BUILD upon approving propose_plan.

export type AgentMode = "build" | "plan";

const READ_ONLY_TOOLS = new Set<string>([
  "propose_plan",
  "ask_user",
  "get_time_info",
  "memory_tool",
  "read",
  "grep",
  "find",
  "ls",
  "web_search",
  "web_fetch",
  "web_extract",
  "browser_open",
  "browser_get_dom",
  "browser_get_text",
  "browser_get_links",
  "browser_current_url",
  "browser_wait_for",
  "browser_screenshot",
  "skill_get_content",
]);

/** Check whether a tool is allowed in PLAN mode. */
export function isToolAllowedInPlanMode(toolName: string): boolean {
  return READ_ONLY_TOOLS.has(toolName);
}

/** System prompt injection for PLAN mode. */
export const PLAN_MODE_SYSTEM_PROMPT = `
[AGENT MODE: PLAN]
You are currently operating in PLAN MODE.
- Your objective is to inspect, analyze, and formulate a clear, step-by-step implementation plan.
- You have read-only tools to examine the workspace, read files, and search information.
- State-modifying and execution tools are locked in this mode. Do not attempt to modify files or execute commands.
- Once your investigation is complete, call the \`propose_plan\` tool with a descriptive title, overview, and implementation steps.
- The user will review your proposal in chat and can accept it (which switches to Build mode for execution) or decline it with adjustments.
`.trim();
