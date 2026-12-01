// workspace/tools/fs-walk.test.ts — walkDirectory skip semantics regression (E2-1)
// Locks three invariants: artifact dirs skipped, .gitignore negation re-includes them, security boundary dirs always skipped.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { walkDirectory } from "./fs-walk";

/** Build a directory tree and return collected relative file paths. */
function collect(files: Record<string, string>, gitignore?: string): string[] {
  const root = mkdtempSync(join(tmpdir(), "rkh-fswalk-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  if (gitignore !== undefined) writeFileSync(join(root, ".gitignore"), gitignore);

  const visited: string[] = [];
  walkDirectory(root, {
    onEntry: (entry) => {
      // .gitignore is fixture metadata, excluded from skip assertions
      if (!entry.isDirectory && entry.relativePath !== ".gitignore") visited.push(entry.relativePath);
    },
  });
  return visited.sort();
}

describe("walkDirectory skip semantics", () => {
  test(".git and node_modules are always skipped (security boundary, unaffected by .gitignore)", () => {
    const visited = collect(
      {
        ".git/config": "x",
        "node_modules/pkg/index.js": "x",
        "src/index.ts": "x",
      },
      // Even explicit .gitignore negation must not re-include security boundary dirs
      "!node_modules/\n",
    );
    expect(visited).toEqual(["src/index.ts"]);
  });

  test("well-known artifact directories are skipped by default", () => {
    const visited = collect({
      "target/debug/app.bin": "x",
      "dist/bundle.js": "x",
      "build/out.o": "x",
      ".next/static/chunk.js": "x",
      "__pycache__/mod.pyc": "x",
      "coverage/lcov.info": "x",
      "src/main.ts": "x",
    });
    expect(visited).toEqual(["src/main.ts"]);
  });

  test("artifact directories can be re-included via .gitignore !name/", () => {
    const visited = collect(
      {
        "build/keep.ts": "x",
        "dist/bundle.js": "x",
      },
      // Re-include build/ (dist remains skipped)
      "!build/\n",
    );
    expect(visited).toEqual(["build/keep.ts"]);
  });

  test("normal source directories are not skipped", () => {
    const visited = collect({
      "src/components/Button.tsx": "x",
      "docs/guide.md": "x",
      "scripts/release.sh": "x",
    });
    expect(visited).toEqual(["docs/guide.md", "scripts/release.sh", "src/components/Button.tsx"]);
  });
});
