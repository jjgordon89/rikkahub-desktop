// Topic 2 H-b unit tests: streaming node frame delta contract.
// Invariant: when diffFingerprints returns non-null, prev + deltas must reconstruct cur exactly;
// any non-append change must return null (fall back to full keyframe).
import { describe, expect, test } from "bun:test";

import { diffFingerprints, fingerprintNode } from "./node-delta";
import { message } from "../foundation/utils";
import type { MessageNode, MessagePart } from "../foundation/types";

function node(parts: MessagePart[], extra?: Partial<MessageNode>): MessageNode {
  const msg = message("ASSISTANT", parts);
  msg.id = "m1";
  return { id: "n1", messages: [msg], selectIndex: 0, ...extra };
}

/** Deep-clone helper to build next-frame nodes without shared mutable references. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("fingerprintNode", () => {
  test("missing selected message -> null (always keyframe)", () => {
    const n = node([{ type: "text", text: "a" }]);
    n.selectIndex = 5;
    expect(fingerprintNode(n)).toBeNull();
  });

  test("text/reasoning use string channel; other parts use JSON fingerprint", () => {
    const fp = fingerprintNode(
      node([
        { type: "text", text: "hello" },
        { type: "reasoning", reasoning: "think", createdAt: "t0" },
        { type: "image", url: "u", metadata: {} },
      ]),
    )!;
    expect(fp.parts.map((p) => p.kind)).toEqual(["string", "string", "json"]);
  });
});

describe("diffFingerprints", () => {
  test("plain text prefix append -> delta list", () => {
    const a = node([{ type: "text", text: "hi" }]);
    const b = clone(a);
    (b.messages[0]!.parts[0] as { text: string }).text = "hi world";
    const deltas = diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)!;
    expect(deltas).toEqual([{ partIndex: 0, baseLen: 2, text: " world" }]);
  });

  test("text and reasoning growing in same frame -> two deltas", () => {
    const a = node([
      { type: "reasoning", reasoning: "t", createdAt: "t0" },
      { type: "text", text: "a" },
    ]);
    const b = clone(a);
    (b.messages[0]!.parts[0] as { reasoning: string }).reasoning = "think";
    (b.messages[0]!.parts[1] as { text: string }).text = "ans";
    const deltas = diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)!;
    expect(deltas).toEqual([
      { partIndex: 0, baseLen: 1, text: "hink" },
      { partIndex: 1, baseLen: 1, text: "ns" },
    ]);
  });

  test("identical -> empty delta list (skip frame)", () => {
    const a = node([{ type: "text", text: "same" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(clone(a))!)).toEqual([]);
  });

  test("part count change (added part) -> null", () => {
    const a = node([{ type: "text", text: "a" }]);
    const b = node([{ type: "text", text: "a" }, { type: "text", text: "" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("part type change -> null", () => {
    const a = node([{ type: "reasoning", reasoning: "x" }]);
    const b = node([{ type: "text", text: "x" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("non-prefix change (rewritten/shortened text) -> null", () => {
    const a = node([{ type: "text", text: "hello world" }]);
    const b = node([{ type: "text", text: "hello earth" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
    const c = node([{ type: "text", text: "hello" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(c)!)).toBeNull();
  });

  test("reasoning metadata change (finishedAt) -> null even when text only grows", () => {
    const a = node([{ type: "reasoning", reasoning: "think", createdAt: "t0", finishedAt: null }]);
    const b = node([{ type: "reasoning", reasoning: "thinking done", createdAt: "t0", finishedAt: "t1" }]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("tool part input/output change -> null", () => {
    const tool = { type: "tool", toolCallId: "c1", toolName: "search", input: { q: "a" }, output: [] } as unknown as MessagePart;
    const a = node([{ type: "text", text: "t" }, tool]);
    const b = clone(a);
    (b.messages[0]!.parts[1] as unknown as { input: object }).input = { q: "ab" };
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("tool single text output prefix growth -> delta (M2-2 bash streaming)", () => {
    const tool = {
      type: "tool", toolCallId: "c1", toolName: "bash", input: { command: "ls" },
      output: [{ type: "text", text: "first\n" }], approvalState: { type: "auto" },
    } as unknown as MessagePart;
    const a = node([tool]);
    const b = clone(a);
    ((b.messages[0]!.parts[0] as unknown as { output: [{ text: string }] }).output[0]).text += "second\n";
    const deltas = diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)!;
    expect(deltas).toEqual([{ partIndex: 0, baseLen: 6, text: "second\n" }]);
  });

  test("tool output metadata change (truncated details) -> null", () => {
    const tool = {
      type: "tool", toolCallId: "c1", toolName: "bash", input: {},
      output: [{ type: "text", text: "x" }], approvalState: { type: "auto" },
    } as unknown as MessagePart;
    const a = node([tool]);
    const b = clone(a);
    const entry = (b.messages[0]!.parts[0] as unknown as { output: [{ text: string; metadata?: object }] }).output[0];
    entry.text += "y";
    entry.metadata = { workspace: { tool: "bash", details: { exitCode: 0 } } };
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("tool output empty -> single entry -> null (kind change falls back to keyframe)", () => {
    const mk = (output: unknown[]) => ({
      type: "tool", toolCallId: "c1", toolName: "bash", input: {}, output, approvalState: { type: "auto" },
    }) as unknown as MessagePart;
    const a = node([mk([])]);
    const b = node([mk([{ type: "text", text: "hi" }])]);
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("message count increase (regenerate branch) -> null", () => {
    const a = node([{ type: "text", text: "t" }]);
    const b = clone(a);
    const second = message("ASSISTANT", [{ type: "text", text: "" }]);
    second.id = "m2";
    b.messages.push(second);
    b.selectIndex = 1;
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("selectIndex change -> null", () => {
    const msg2 = message("ASSISTANT", [{ type: "text", text: "alt" }]);
    msg2.id = "m2";
    const a = node([{ type: "text", text: "t" }]);
    a.messages.push(msg2);
    const b = clone(a);
    b.selectIndex = 1;
    expect(diffFingerprints(fingerprintNode(a)!, fingerprintNode(b)!)).toBeNull();
  });

  test("reconstruction invariant: prev + deltas equals cur across chunk sequence", () => {
    let cur = node([
      { type: "reasoning", reasoning: "", createdAt: "t0" },
      { type: "text", text: "" },
    ]);
    const chunks = ["str", "eam", "ing ", "delta ", "reconstruction"];
    for (const chunk of chunks) {
      const next = clone(cur);
      (next.messages[0]!.parts[0] as { reasoning: string }).reasoning += chunk;
      (next.messages[0]!.parts[1] as { text: string }).text += chunk.split("").reverse().join("");
      const deltas = diffFingerprints(fingerprintNode(cur)!, fingerprintNode(next)!)!;
      expect(deltas).not.toBeNull();
      // Simulate client-side apply
      const rebuilt = clone(cur);
      for (const d of deltas) {
        const part = rebuilt.messages[0]!.parts[d.partIndex]! as { text?: string; reasoning?: string; type: string };
        const field = part.type === "text" ? "text" : "reasoning";
        expect((part[field as "text"] ?? "").length).toBe(d.baseLen);
        part[field as "text"] = (part[field as "text"] ?? "") + d.text;
      }
      expect(rebuilt).toEqual(next);
      cur = next;
    }
  });
});
