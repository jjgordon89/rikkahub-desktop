// workspace/tools/embedded-bash.ts — Lazy extraction of embedded Windows bash runtime.
//
// Fallback at the end of the bash probe chain: user shellPath -> system Git Bash -> embedded bash.
// Extracted on first use via Bun.Archive into pc-data/runtime-bin/bash/ and verified with a version stamp.
// Uses the same workspace boundary and approval rules as system bash.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import bashBundlePath from "../../assets/bash-bundle.tar.gz" with { type: "file" };
import { embeddedBashDir, embeddedBashExe, embeddedBashStampPath } from "../../foundation/paths";
import { reportError } from "../../observability/app-errors";
import { getBashShellConfig, shellRunsBash } from "./shell";

// Matches bash-bundle.version.json emitted by build-bash-bundle.ts.
interface BundleManifest {
  bundleVersion: string;
  sha256: string;
}

// Embedded bundle manifest constant (aligned with assets/bash-bundle.version.json).
import bundleManifestJson from "../../assets/bash-bundle.version.json";
const bundleManifest = bundleManifestJson as BundleManifest;

/** Compare extracted version stamp against embedded manifest; mismatch triggers re-extraction. */
function stampMatches(): boolean {
  try {
    const stamp = JSON.parse(readFileSync(embeddedBashStampPath, "utf-8")) as { bundleVersion?: string };
    return stamp.bundleVersion === bundleManifest.bundleVersion;
  } catch {
    // Missing or corrupt stamp -> treat as mismatch and re-extract.
    return false;
  }
}

/**
 * Sync fast path: returns bash.exe path if already extracted with matching stamp, else null.
 * Checks existsSync and non-empty size in case antivirus removed the binary.
 */
export function embeddedBashAvailableSync(): string | null {
  if (process.platform !== "win32") return null;
  if (!existsSync(embeddedBashExe) || statSync(embeddedBashExe).size === 0) return null;
  return stampMatches() ? embeddedBashExe : null;
}

// In-process single-flight lock; cleared on failure so callers can retry.
let landingPromise: Promise<string> | null = null;

/**
 * Async lazy extraction returning usable bash.exe path; clears lock and reports error on failure.
 */
export function ensureEmbeddedBash(): Promise<string> {
  if (process.platform !== "win32") {
    return Promise.reject(new Error("embedded bash is Windows-only"));
  }
  const cached = embeddedBashAvailableSync();
  if (cached) return Promise.resolve(cached);

  landingPromise ??= (async () => {
    try {
      // Stamp mismatch (upgrade) -> clean directory and re-extract.
      if (existsSync(embeddedBashDir) && !stampMatches()) {
        rmSync(embeddedBashDir, { recursive: true, force: true });
      }
      mkdirSync(embeddedBashDir, { recursive: true });

      // Extract embedded archive via Bun.Archive (rejects absolute paths/unsafe symlinks; includes etc/fstab for /tmp).
      const bytes = await Bun.file(bashBundlePath).bytes();
      await new Bun.Archive(bytes).extract(embeddedBashDir);

      // Smoke check: verify extracted bash can execute echo.
      if (!existsSync(embeddedBashExe) || !shellRunsBash(getBashShellConfig(embeddedBashExe))) {
        throw new Error("embedded bash extracted but failed echo verification");
      }

      // Write version stamp only after verification succeeds.
      writeFileSync(embeddedBashStampPath, JSON.stringify({ bundleVersion: bundleManifest.bundleVersion, landedAt: Date.now() }));
      return embeddedBashExe;
    } catch (err) {
      landingPromise = null; // Do not cache failed promise; allow retry
      reportError("workspace", "warn", "Embedded bash extraction failed; falling back to system probe", err, "embedded_bash_land_failed");
      throw err;
    }
  })();
  return landingPromise;
}

/** Test hook: reset extraction lock without deleting extracted files. */
export function _resetEmbeddedBashForTest(): void {
  landingPromise = null;
}
