// settings-outbound-sanitize-guard.test.ts — Static source guard ensuring outbound settings
// responses/SSE frames always pass through stripAuthSecrets.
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

describe("settings outbound sanitization guard", () => {
  test("api/ never sends raw state.settings in responses or SSE frames", () => {
    const offenders: string[] = [];
    for (const file of tsFilesUnder(import.meta.dir)) {
      const src = readFileSync(file, "utf8");
      // Matches raw `settings: state.settings` (wrapped stripAuthSecrets(...) does not match).
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        if (/settings:\s*state\.settings\b/.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("handlers/data restore/import responses all call stripAuthSecrets", () => {
    const src = readFileSync(join(import.meta.dir, "handlers", "data.ts"), "utf8");
    const sanitized = src.match(/settings:\s*stripAuthSecrets\(state\.settings\)/g) ?? [];
    // 6 sites: webdav restore x2, s3 restore x2, import x2 (zip/json).
    expect(sanitized.length).toBe(6);
  });
});
