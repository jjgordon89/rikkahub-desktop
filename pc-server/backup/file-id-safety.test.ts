// Full audit 5-1 (P0) unit regression: safe lower bound for new file IDs on restore, never colliding with occupied ID space.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { nextFileIdSafeFloor } from "./import";
import { setState, state } from "../persistence/json-store";
import type { State } from "../foundation/types";

const priorState = state;
afterAll(() => setState(priorState));

describe("nextFileIdSafeFloor", () => {
  test("takes max of in-memory nextFileId, files ledger, and on-disk filenames", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-fileid-"));
    writeFileSync(join(dir, "12.png"), "x");
    writeFileSync(join(dir, "30"), "x"); // Extensionless files on disk must also be recognized
    writeFileSync(join(dir, "notes.txt"), "x"); // Ignore non-numeric names
    writeFileSync(join(dir, "restored-999-7.png"), "x"); // Restore batch files do not count toward ID space
    setState({ nextFileId: 5, files: [{ id: 9 }] } as unknown as State);

    expect(nextFileIdSafeFloor(dir)).toBe(31); // Max on disk is 30 -> 31
  });

  test("uses in-memory ledger when higher than disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "rkh-fileid2-"));
    writeFileSync(join(dir, "3.png"), "x");
    setState({ nextFileId: 100, files: [] } as unknown as State);
    expect(nextFileIdSafeFloor(dir)).toBe(100);
  });

  test("falls back to 1 when directory is missing and state is empty (fresh install)", () => {
    setState(undefined as unknown as State);
    expect(nextFileIdSafeFloor(join(tmpdir(), "rkh-nonexistent-dir"))).toBe(1);
  });
});
