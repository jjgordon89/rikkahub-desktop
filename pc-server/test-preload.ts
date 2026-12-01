// bun test preload (mounted via root bunfig.toml): pins dataDir to a disposable temp dir before any
// tested module loads. paths.ts freezes dataDir on first import — without this preload, the first test
// without RIKKAHUB_PC_DATA_DIR would write into the developer's real pc-data. Test files that set their
// own RIKKAHUB_PC_DATA_DIR before importing paths still override this cleanly.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.RIKKAHUB_PC_DATA_DIR) {
  process.env.RIKKAHUB_PC_DATA_DIR = mkdtempSync(join(tmpdir(), "rkh-test-data-"));
}

// Cross-test isolation: reset workspaceLastPermissionPreset before each test.
//
// updateWorkspace writes the user's chosen preset to global state.settings.workspaceLastPermissionPreset,
// which createWorkspace reads as the default. Because tests share state, leaking full_access/confirm_each
// breaks subsequent tests expecting balanced.
//
// Resetting here via preload beforeEach covers every test file at the source so createWorkspace always
// sees null (-> balanced).
//
// Lazy-import json-store inside beforeEach (never top-level) so paths.ts does not freeze dataDir
// before test files can set RIKKAHUB_PC_DATA_DIR.
//
// Does not affect single-test preset memory tests; beforeEach only runs between test() cases.
import { beforeEach } from "bun:test";

beforeEach(async () => {
  const { state } = await import("./persistence/json-store");
  if (state?.settings) state.settings.workspaceLastPermissionPreset = null;
});
