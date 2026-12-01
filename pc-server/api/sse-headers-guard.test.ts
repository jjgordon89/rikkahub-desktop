// Batch 7 R5-2 guard: all SSE response headers in api/ must be constructed via sseHeaders() in request.ts
// (which includes X-Accel-Buffering: no to disable reverse-proxy buffering). Locks down regressions
// where new SSE endpoints hand-write response headers. Outbound Accept: text/event-stream is excluded.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFilesUnder(full));
    else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

describe("SSE response headers single-source guard (R5-2)", () => {
  test("no hand-written text/event-stream response headers in api/ outside request.ts", () => {
    const offenders: string[] = [];
    for (const file of tsFilesUnder(import.meta.dir)) {
      if (file.endsWith("request.ts")) continue;
      const src = readFileSync(file, "utf8");
      if (/["']Content-Type["']\s*:\s*["']text\/event-stream/.test(src)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
