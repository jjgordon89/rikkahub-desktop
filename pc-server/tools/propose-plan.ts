// tools/propose-plan.ts — Structured plan submission tool for PLAN mode
// Aligned with Android rikkahub-agent:
// Called in PLAN mode after code review and design to present an interactive card with plan title, overview,
// execution steps, and Markdown details.
// After user approval, automatically switches the conversation to BUILD mode with write permissions enabled.

import type { ToolOutputEntry } from "../foundation/types";

export const PROPOSE_PLAN_TOOL_NAME = "propose_plan";

export interface ProposePlanInput {
  title: string;
  overview?: string;
  steps?: string[];
  plan_markdown?: string;
}

export const proposePlanToolSchema = {
  type: "function" as const,
  function: {
    name: PROPOSE_PLAN_TOOL_NAME,
    description:
      "Propose a structured implementation plan to the user for review in Plan Mode. " +
      "The user will be presented with an interactive plan card in chat to review, accept, or decline. " +
      "If accepted, the conversation automatically transitions to Build Mode for execution.",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "A concise title summarizing the plan",
        },
        overview: {
          type: "string",
          description: "A brief high-level summary of what the plan achieves",
        },
        steps: {
          type: "array",
          items: { type: "string" },
          description: "Ordered list of concrete implementation steps",
        },
        plan_markdown: {
          type: "string",
          description: "Detailed markdown content of the plan",
        },
      },
      required: ["title"],
    },
  },
};

/** Parse propose_plan arguments */
export function parseProposePlanInput(args: unknown): ProposePlanInput {
  if (!args || typeof args !== "object") {
    return { title: "Implementation Plan" };
  }
  const obj = args as Record<string, unknown>;
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "Implementation Plan";
  const overview = typeof obj.overview === "string" ? obj.overview.trim() : undefined;
  const steps = Array.isArray(obj.steps)
    ? obj.steps.map((s) => String(s)).filter((s) => s.length > 0)
    : undefined;
  const plan_markdown = typeof obj.plan_markdown === "string" ? obj.plan_markdown : undefined;

  return { title, overview, steps, plan_markdown };
}

/** Produce tool output result after user decision */
export function formatProposePlanResult(approved: boolean, feedback?: string): ToolOutputEntry[] {
  const payload = approved
    ? {
        status: "plan_approved",
        mode: "BUILD",
        message: "The plan was approved by the user. Switched to Build Mode. You may now proceed with execution.",
      }
    : {
        status: "plan_declined",
        mode: "PLAN",
        message: `The user declined this proposal.${feedback ? ` Feedback: ${feedback}` : " Please revise your plan accordingly."}`,
      };

  return [{ type: "text", text: JSON.stringify(payload, null, 2) }];
}
