// api/node-delta.ts — Incremental delta detection for streaming node frames (Topic 2 H-b, pure functions, unit-tested)
//
// Problem: every 33ms coalesced node_update frame carries the full growing MessageNode, costing O(N^2) bytes for stream length N;
// frontend parses and replaces the whole node every frame -> GC churn, compounding H-a highlighting on the main thread,
// and amplified further when multiple tabs (1.5.0) share the stream.
//
// Solution: on flush, compare current node against the last broadcast fingerprint —
// - Pure prefix growth of text/reasoning only (other part fields byte-identical) -> text_delta frame,
//   O(delta) bytes;
// - Any other change (part add/remove/type change/tool I/O/message add/remove/selectIndex/metadata)
//   -> fall back to full node_update keyframe.
//
// Correctness does not assume append-only generation: delta eligibility is verified per part (startsWith,
// engine-level memcmp, ~10us for 300KB). Client self-validates with baseLen (tolerates snapshot overlap, rejects gaps),
// and resubscribes for a full snapshot on mismatch — lost or reordered deltas never misrender, only degrade to a resync.

import type { MessageNode } from "../foundation/types";

/** Delta-eligible tool part: output is a single text item (normal shape for streaming bash output). */
function isStreamableToolPart(part: Record<string, unknown>): boolean {
  if (part.type !== "tool" || !Array.isArray(part.output) || part.output.length !== 1) return false;
  const entry = part.output[0] as Record<string, unknown> | null;
  return !!entry && typeof entry === "object" && !Array.isArray(entry)
    && entry.type === "text" && typeof entry.text === "string";
}

export interface TextDeltaEntry {
  partIndex: number;
  baseLen: number;
  text: string;
}

/** string: delta-eligible text carrier (value=text, meta=JSON of other part fields); json: whole fingerprint. */
type PartShape =
  | { kind: "string"; type: string; value: string; meta: string }
  | { kind: "json"; type: string; value: string };

export interface NodeBroadcastFingerprint {
  messageIds: string;
  selectIndex: number;
  messageId: string;
  parts: PartShape[];
}

/** Compute fingerprint of current node state; returns null if structure is unrecognized (e.g. missing selected message) -> always keyframe. */
export function fingerprintNode(node: MessageNode): NodeBroadcastFingerprint | null {
  const msg = node.messages[node.selectIndex];
  if (!msg || typeof msg.id !== "string" || !Array.isArray(msg.parts)) return null;
  const parts: PartShape[] = [];
  for (const part of msg.parts) {
    if (!part || typeof part !== "object" || Array.isArray(part)) return null;
    if (part.type === "text" && typeof part.text === "string") {
      const { text, ...meta } = part;
      parts.push({ kind: "string", type: "text", value: text, meta: JSON.stringify(meta) });
    } else if (part.type === "reasoning" && typeof part.reasoning === "string") {
      const { reasoning, ...meta } = part;
      parts.push({ kind: "string", type: "reasoning", value: reasoning, meta: JSON.stringify(meta) });
    } else if (isStreamableToolPart(part)) {
      // Workspace bash streaming output (M2-2): when tool part output is a single text item, treat that text as
      // delta-eligible and fold all other fields (input/approvalState/item metadata...) into meta fingerprint —
      // any meta change (e.g. attaching details after truncation) falls back to keyframe; correctness does not assume append-only.
      const output = (part as unknown as { output: [{ type: "text"; text: string }] }).output;
      const metaShape = { ...part, output: [{ ...output[0], text: "" }] };
      parts.push({ kind: "string", type: "tool", value: output[0].text, meta: JSON.stringify(metaShape) });
    } else {
      parts.push({ kind: "json", type: String(part.type ?? ""), value: JSON.stringify(part) });
    }
  }
  return {
    messageIds: node.messages.map((m) => m?.id).join("\u0000"),
    selectIndex: node.selectIndex,
    messageId: msg.id,
    parts,
  };
}

/**
 * Compare two fingerprints.
 * Returns null = not delta-eligible (requires node_update keyframe);
 * Returns []   = identical to previous frame (can skip sending);
 * Otherwise returns the list of deltas for a text_delta frame.
 */
export function diffFingerprints(
  prev: NodeBroadcastFingerprint,
  cur: NodeBroadcastFingerprint,
): TextDeltaEntry[] | null {
  if (
    prev.messageIds !== cur.messageIds ||
    prev.selectIndex !== cur.selectIndex ||
    prev.messageId !== cur.messageId ||
    prev.parts.length !== cur.parts.length
  ) {
    return null;
  }
  const deltas: TextDeltaEntry[] = [];
  for (let i = 0; i < cur.parts.length; i++) {
    const a = prev.parts[i]!;
    const b = cur.parts[i]!;
    if (a.kind !== b.kind || a.type !== b.type) return null;
    if (a.kind === "string" && b.kind === "string") {
      if (a.meta !== b.meta) return null;
      if (a.value === b.value) continue;
      if (!b.value.startsWith(a.value)) return null;
      deltas.push({ partIndex: i, baseLen: a.value.length, text: b.value.slice(a.value.length) });
    } else if (a.value !== b.value) {
      return null;
    }
  }
  return deltas;
}
