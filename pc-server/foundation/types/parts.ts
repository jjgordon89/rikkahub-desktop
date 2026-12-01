// foundation/types/parts.ts — MessagePart discriminated union (5.4 type hardening)
//
// Blueprint: web-ui/app/types/parts.ts (frontend/backend contract must match), aligned with Android
// UIMessagePart in Message.kt. Core app data structure used across state.json, SSE, backup zip,
// and Android interop — field changes are frozen contract changes requiring cross-platform sync.
//
// Implementation notes:
// - Intentionally uses type aliases instead of interfaces so TS gives implicit index signatures,
//   making MessagePart directly assignable to JsonValue for JSON persistence/broadcast/backup.
// - Extensions (e.g. OCR results metadata.ocrText/ocrStatus) always go under metadata (JsonValue).

import type { JsonValue } from "./index";

export type ToolApprovalState =
  | { type: "auto" }
  // reason: approval rationale (dangerous command / out-of-workspace target) shown on approval card;
  // optional, defaults to per-item confirmation. Safe for Android polymorphic decoding.
  | { type: "pending"; reason?: string }
  | { type: "approved" }
  | { type: "denied"; reason: string }
  | { type: "answered"; answer: string };

type BaseMessagePart = {
  metadata?: Record<string, JsonValue> | null;
};

export type TextPart = BaseMessagePart & {
  type: "text";
  text: string;
};

export type ImagePart = BaseMessagePart & {
  type: "image";
  url: string;
};

export type VideoPart = BaseMessagePart & {
  type: "video";
  url: string;
};

export type AudioPart = BaseMessagePart & {
  type: "audio";
  url: string;
};

export type DocumentPart = BaseMessagePart & {
  type: "document";
  url: string;
  fileName: string;
  mime: string;
};

export type ReasoningPart = BaseMessagePart & {
  type: "reasoning";
  reasoning: string;
  createdAt?: string;
  finishedAt?: string | null;
};

/** Error payload written to output on tool failure. Legacy contract shape ({error} bare object,
 *  no type discriminator) parsed defensively by frontend and replay layer — do not change. */
export type ToolErrorOutput = { type?: undefined; error: string };

/** Sentinel written to output when ask_user suspends (tools/local.ts runAskUserTool).
 *  Coordinator pauses generation upon seeing it and replaces it on resume. */
export type ToolPendingOutput = {
  type?: undefined;
  pending: true;
  questions?: JsonValue[];
  note?: string;
};

/** Valid ToolPart.output entries: standard parts plus two legacy contract payloads. */
export type ToolOutputEntry = MessagePart | ToolErrorOutput | ToolPendingOutput;

export type ToolPart = BaseMessagePart & {
  type: "tool";
  toolCallId: string;
  toolName: string;
  input: string;
  output: ToolOutputEntry[];
  approvalState: ToolApprovalState;
};

/** Placeholder before first token; stripped on real delta and never persisted to history. */
export type LoadingPart = BaseMessagePart & {
  type: "loading";
  label?: string;
};

export type MessagePart =
  | TextPart
  | ImagePart
  | VideoPart
  | AudioPart
  | DocumentPart
  | ReasoningPart
  | ToolPart
  | LoadingPart;

/** Runtime mirror of MessagePart discriminators. Adding a MessagePart member without registering here
 *  fails compilation (bidirectional assertions below); android-contract-sync.test.ts enforces Android
 *  compatibility (known UIMessagePart type or PC_ONLY_MESSAGE_PART_TYPES export filter). */
export const PC_MESSAGE_PART_TYPES = ["text", "image", "video", "audio", "document", "reasoning", "tool", "loading"] as const;
type AssertTrue<T extends true> = T;
type MutuallyEqual<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
export type _PartRegistryComplete = AssertTrue<
  MutuallyEqual<(typeof PC_MESSAGE_PART_TYPES)[number], MessagePart["type"]>
>;
