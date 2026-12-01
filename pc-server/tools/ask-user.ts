// tools/ask-user.ts — Single source of truth for the ask_user tool (shared by chat engine + pi workspace engine).
//
// Rule: pure functions, zero I/O, zero state. Schema / normalization / answer merging / replay text all live here;
// both engine adapters (chat tools/local.ts pending sentinel, pi-engine gateAskUser
// custom tool) are thin wrappers to prevent drift between model and UI surfaces.
//
// Shared frontend/backend: web-ui imports pure functions & types via @server alias (same pattern as app/types/parts.ts)
// so UI parsing/merging matches backend verbatim without duplicating logic.
//
// Compatibility contract (frozen): ToolApprovalState.answered.answer is a flat JSON string
//   {"answers": { [questionId]: string }}. Multi-select answers are joined with ", " per APP rules (custom text
//   appended last), no nested structure — historical parts and Android store it this way.

import { isRecord } from "../foundation/utils";
import type { JsonValue } from "../foundation/types";

export const ASK_USER_TOOL_NAME = "ask_user";

/** Max 3 questions per call (same clamp as codex: too many questions overwhelm users; model should batch). */
export const ASK_USER_MAX_QUESTIONS = 3;

export type AskUserSelectionType = "text" | "single" | "multi";

export interface AskUserQuestion {
  id: string;
  question: string;
  /** Always populated after normalization: omitted/invalid defaults to "text" (plain text). */
  selectionType: AskUserSelectionType;
  /** Suggested options (plain strings; may be empty array for plain text questions). */
  options: string[];
}

/** Normalized answer map: questionId -> user answer (multi-select already joined with ", "). */
export type AskUserAnswerMap = Record<string, string>;

const SELECTION_TYPES: readonly AskUserSelectionType[] = ["text", "single", "multi"];

/** Model-facing schema fragment for questions array (used in definitions.ts, shared by both engines). */
export function askUserQuestionsSchema(): Record<string, JsonValue> {
  return {
    type: "array",
    description: "List of questions to ask the user (1 to 3)",
    items: {
      type: "object",
      properties: {
        id: { type: "string", description: "Unique identifier for this question" },
        question: { type: "string", description: "The question text to display to the user" },
        options: {
          type: "array",
          description: "Optional list of suggested options for the user to choose from",
          items: { type: "string" },
        },
        selection_type: {
          type: "string",
          enum: ["text", "single", "multi"],
          description:
            "Answer type: text (free text input, default), single (select one option or enter custom text), multi (select options and/or enter custom text)",
        },
      },
      required: ["id", "question"],
    },
  };
}

/** Model-facing tool description (aligned with codex/APP: states every type allows free text, multi merges with options). */
export const ASK_USER_TOOL_DESCRIPTION =
  "Ask the user one or more questions when you need clarification, additional information, or confirmation. " +
  "Each question can optionally provide a list of suggested options for the user to choose from. " +
  "The user may provide a free-text answer for every question, including single and multi selection questions. " +
  "For multi selection questions, custom text can be combined with selected options. " +
  "The answers will be returned as a JSON object mapping question IDs to the user's responses.";

/** Server-side normalization (codex-style "never trust the model"): fixes items, clamps count, fills defaults. Returns {error} so caller
 *  can feed it back to the model to retry instead of swallowing malformed input. Also used for tolerant parsing of legacy parts (UI/replay). */
export function normalizeAskUserQuestions(
  raw: unknown,
): { questions: AskUserQuestion[] } | { error: string } {
  const list = Array.isArray(raw) ? raw : [];
  const questions: AskUserQuestion[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const question = typeof item.question === "string" ? item.question.trim() : "";
    if (!id || !question) continue;
    const selectionType: AskUserSelectionType = SELECTION_TYPES.includes(
      item.selection_type as AskUserSelectionType,
    )
      ? (item.selection_type as AskUserSelectionType)
      : "text";
    const options = (Array.isArray(item.options) ? item.options : [])
      .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
      .map((o) => o.trim());
    questions.push({ id, question, selectionType, options });
  }
  if (questions.length === 0) return { error: "ask_user requires at least one valid question (each with a non-empty id and question)" };
  if (questions.length > ASK_USER_MAX_QUESTIONS) {
    return { error: `ask_user accepts at most ${ASK_USER_MAX_QUESTIONS} questions per call, got ${questions.length}` };
  }
  return { questions };
}

/** Tolerantly read answered.answer (flat {"answers":{qid:string}} contract). Parse failure / non-object -> empty map. */
export function parseAskUserAnswer(answerString: string): AskUserAnswerMap {
  try {
    const parsed = JSON.parse(answerString);
    if (!isRecord(parsed) || !isRecord(parsed.answers)) return {};
    const out: AskUserAnswerMap = {};
    for (const [key, value] of Object.entries(parsed.answers)) {
      if (typeof value === "string") out[key] = value;
      else if (Array.isArray(value)) out[key] = value.filter((v): v is string => typeof v === "string").join(", ");
    }
    return out;
  } catch {
    return {};
  }
}

/** Answer merging (APP rules, shared by both engines + UI): multi = selected options + non-empty custom text joined by comma,
 *  custom text appended last; text/single = raw text box value (chip selection already written back). */
export function mergeAskUserAnswer(
  selectionType: AskUserSelectionType,
  selected: string[],
  customText: string,
): string {
  const text = customText.trim();
  if (selectionType !== "multi") return text || (selected[0] ?? "");
  const parts = [...selected.map((s) => s.trim()).filter(Boolean)];
  if (text) parts.push(text);
  return parts.join(", ");
}

/** Merge raw UI selections ({selected, customText} per question) into the contract answer map. */
export function buildAskUserAnswerMap(
  questions: AskUserQuestion[],
  raw: Record<string, { selected: string[]; customText: string }>,
): AskUserAnswerMap {
  const out: AskUserAnswerMap = {};
  for (const q of questions) {
    const entry = raw[q.id] ?? { selected: [], customText: "" };
    out[q.id] = mergeAskUserAnswer(q.selectionType, entry.selected, entry.customText);
  }
  return out;
}

/** Serialize into the persisted/replay answer string (flat contract). */
export function serializeAskUserAnswer(map: AskUserAnswerMap): string {
  return JSON.stringify({ answers: map });
}

/** Chat engine pending sentinel (used by tools/local.ts): returns null on normalization failure so caller throws back to model. */
export function buildAskUserPending(
  args: Record<string, JsonValue>,
): { pending: true; questions: AskUserQuestion[]; note: string } | { error: string } {
  const normalized = normalizeAskUserQuestions(args.questions);
  if ("error" in normalized) return { error: normalized.error };
  return {
    pending: true,
    questions: normalized.questions,
    note: "The question has been shown in the conversation. Wait for the user answer before continuing.",
  };
}
