// workspace/performance.test.ts — Headless backend performance invariants (M4-2):
//   1) Bounded memory + disk spill for 20MB bash output;
//   2) O(N) linear streaming delta transmission instead of O(N^2) full-node resends.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OutputAccumulator } from "./tools/output-accumulator";
import { DEFAULT_MAX_BYTES } from "./tools/truncate";
import { diffFingerprints, fingerprintNode } from "../api/node-delta";
import type { MessageNode } from "../foundation/types";

describe("bounded memory + disk spill (bash streaming)", () => {
  test("20MB output: display <= 50KB, retained memory < 1MB, full output on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-perf-"));
    const acc = new OutputAccumulator({ tempFileDir: dir, tempFilePrefix: "perf" });

    const oneMb = Buffer.alloc(1024 * 1024, 0x61); // 'a' * 1MB
    const totalMb = 20;
    for (let i = 0; i < totalMb; i++) acc.append(oneMb);
    acc.finish();

    const snap = acc.snapshot({ persistIfTruncated: true });
    await acc.closeTempFile();

    // Display snapshot is tail-truncated to 50KB
    expect(Buffer.byteLength(snap.content, "utf-8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(snap.truncation.truncated).toBe(true);
    expect(snap.truncation.totalBytes).toBe(totalMb * 1024 * 1024);

    // Full output lives on disk, not in memory
    expect(snap.fullOutputPath).toBeTruthy();
    expect(statSync(snap.fullOutputPath!).size).toBe(totalMb * 1024 * 1024);

    // Verify retained memory stays bounded after disk spill
    const priv = acc as unknown as { rawChunks: Buffer[]; tailText: string };
    const retained = priv.rawChunks.reduce((s, b) => s + b.length, 0) + Buffer.byteLength(priv.tailText, "utf-8");
    expect(retained).toBeLessThan(1024 * 1024); // < 1MB retained for 20MB stream
  });
});

describe("O(N) streaming deltas vs O(N^2) full-node resends", () => {
  function nodeWithToolText(text: string): MessageNode {
    return {
      messages: [
        {
          id: "m1",
          role: "ASSISTANT",
          parts: [{ type: "tool", toolName: "bash", toolCallId: "c1", input: "{}", output: [{ type: "text", text }] }],
        },
      ],
      selectIndex: 0,
    } as unknown as MessageNode;
  }

  test("growing tool text output: total delta bytes = final length with zero keyframe fallbacks", () => {
    const step = 4096;
    const steps = 500; // ~2MB final
    let acc = "";
    let prev = fingerprintNode(nodeWithToolText(acc))!;
    let totalDeltaBytes = 0;
    let keyframes = 0;

    for (let i = 0; i < steps; i++) {
      acc += "x".repeat(step);
      const cur = fingerprintNode(nodeWithToolText(acc))!;
      const deltas = diffFingerprints(prev, cur);
      if (deltas === null) {
        keyframes++;
      } else {
        totalDeltaBytes += deltas.reduce((s, d) => s + d.text.length, 0);
      }
      prev = cur;
    }

    // Each frame sends only the new chunk with zero keyframe fallbacks
    expect(keyframes).toBe(0);
    // Linear: every byte sent once, total equals final length
    expect(totalDeltaBytes).toBe(step * steps);
    // Orders of magnitude smaller than resending full node every frame
    const naiveQuadratic = (step * steps * (steps + 1)) / 2;
    expect(totalDeltaBytes).toBeLessThan(naiveQuadratic / 100);
  });
});
