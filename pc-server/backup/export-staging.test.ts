// 5-2/5-3 regression: zip timeout scales with size; attachment staging returns failure count instead of swallowing silently.
// R4-6 regression: cross-platform staging filename sanitization (illegal chars / trailing dots / reserved device names / long names).
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { adaptiveZipTimeoutMs, sanitizeStagingFileName, stageUploadFilesInto } from "./export";

describe("adaptiveZipTimeoutMs(5-2)", () => {
  test("keeps 120s base timeout for small archives", () => {
    expect(adaptiveZipTimeoutMs(0)).toBe(120_000);
    expect(adaptiveZipTimeoutMs(10 * 1024 * 1024)).toBe(120_000 + 1250);
  });

  test("scales timeout with size for multi-GB attachment archives (regression for old 120s cap)", () => {
    const fourGb = 4 * 1024 * 1024 * 1024;
    const ms = adaptiveZipTimeoutMs(fourGb);
    expect(ms).toBeGreaterThan(120_000);
    expect(ms).toBe(120_000 + 4096 * 125);
  });

  test("caps timeout at 30 minutes without unbounded growth", () => {
    expect(adaptiveZipTimeoutMs(Number.MAX_SAFE_INTEGER)).toBe(30 * 60_000);
  });
});

describe("stageUploadFilesInto(5-3)", () => {
  test("counts successes and failures separately, continues on failure, and records firstError", () => {
    const root = mkdtempSync(join(tmpdir(), "rikka-stage-test-"));
    try {
      const stage = join(root, "upload");
      mkdirSync(stage, { recursive: true });
      const okSrc = join(root, "ok.bin");
      writeFileSync(okSrc, "hello");

      const progress: string[] = [];
      const result = stageUploadFilesInto(
        stage,
        [
          { srcPath: join(root, "missing-a.bin"), name: "1.bin" },
          { srcPath: okSrc, name: "2.bin" },
          { srcPath: join(root, "missing-b.bin"), name: "3.bin" },
        ],
        (msg) => progress.push(msg),
      );

      expect(result.staged).toBe(1);
      expect(result.failed).toBe(2);
      expect(result.firstError).toContain("1.bin");
      expect(readFileSync(join(stage, "2.bin"), "utf8")).toBe("hello");
      expect(progress.length).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns failed=0 and no firstError when all succeed", () => {
    const root = mkdtempSync(join(tmpdir(), "rikka-stage-test-"));
    try {
      const stage = join(root, "upload");
      mkdirSync(stage, { recursive: true });
      const src = join(root, "a.bin");
      writeFileSync(src, "x");
      const result = stageUploadFilesInto(stage, [{ srcPath: src, name: "a.bin" }]);
      expect(result).toEqual({ staged: 1, failed: 0, firstError: undefined });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("sanitizeStagingFileName(R4-6)", () => {
  test("replaces Windows illegal and control chars with _ and strips trailing dots/spaces", () => {
    expect(sanitizeStagingFileName("安卓:截图*2024?.png")).toBe("安卓_截图_2024_.png");
    expect(sanitizeStagingFileName("a<b>c|d.txt")).toBe("a_b_c_d.txt");
    expect(sanitizeStagingFileName("附件#3.png")).toBe("附件_3.png"); // D4: # is a reference anchor delimiter
    expect(sanitizeStagingFileName(`tab${String.fromCharCode(9)}name.txt`)).toBe("tab_name.txt");
    expect(sanitizeStagingFileName("trailing. ")).toBe("trailing");
    expect(sanitizeStagingFileName("normal-file.pdf")).toBe("normal-file.pdf");
  });

  test("prefixes reserved device names (bare/with ext/any case) without affecting similar normal names", () => {
    expect(sanitizeStagingFileName("CON.png")).toBe("_CON.png");
    expect(sanitizeStagingFileName("nul")).toBe("_nul");
    expect(sanitizeStagingFileName("aux.tar.gz")).toBe("_aux.tar.gz");
    expect(sanitizeStagingFileName("Com1.txt")).toBe("_Com1.txt");
    expect(sanitizeStagingFileName("console.png")).toBe("console.png");
    expect(sanitizeStagingFileName("communication.md")).toBe("communication.md");
  });

  test("truncates long stems preserving extension, returns empty string if sanitized name is empty (caller falls back to id)", () => {
    const long = "x".repeat(300) + ".jpeg";
    const out = sanitizeStagingFileName(long);
    expect(out.length).toBe(150);
    expect(out.endsWith(".jpeg")).toBe(true);
    expect(sanitizeStagingFileName("???")).toBe("___");
    expect(sanitizeStagingFileName("")).toBe("");
    expect(sanitizeStagingFileName("...")).toBe("");
  });
});
