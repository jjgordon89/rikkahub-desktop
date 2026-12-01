// scripts/bump-version.ts — Single entry point to bump version across all 4 files (N-6)
// Usage: bun run version:bump 2.0.0-preview (from pc-server/)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const newVersion = process.argv[2];
// Accepts semver x.y.z and prerelease suffixes (e.g. x.y.z-preview).
if (!newVersion || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(newVersion)) {
  console.error("Usage: bun run version:bump <x.y.z[-prerelease]> (e.g. 2.0.0-preview)");
  process.exit(1);
}

const root = join(import.meta.dir, "..", "..");

const targets: Array<{ file: string; pattern: RegExp; replacement: string }> = [
  {
    file: join(root, "pc-server", "updates", "index.ts"),
    pattern: /export const APP_VERSION = "[^"]+";/,
    replacement: `export const APP_VERSION = "${newVersion}";`,
  },
  {
    file: join(root, "web-ui", "src-tauri", "tauri.conf.json"),
    pattern: /"version": "[^"]+",/,
    replacement: `"version": "${newVersion}",`,
  },
  {
    file: join(root, "web-ui", "src-tauri", "Cargo.toml"),
    pattern: /^version = "[^"]+"$/m,
    replacement: `version = "${newVersion}"`,
  },
  {
    // Frontend version displayed on the About page.
    file: join(root, "web-ui", "app", "components", "settings", "about.tsx"),
    pattern: /const APP_VERSION = "[^"]+";/,
    replacement: `const APP_VERSION = "${newVersion}";`,
  },
];

for (const target of targets) {
  const content = readFileSync(target.file, "utf8");
  if (!target.pattern.test(content)) {
    console.error(`Version declaration not found: ${target.file} (pattern ${target.pattern})`);
    process.exit(1);
  }
  const next = content.replace(target.pattern, target.replacement);
  writeFileSync(target.file, next);
  console.log(`Updated: ${target.file}`);
}

// Re-verify immediately with check-version-sync
const proc = Bun.spawnSync(["bun", "run", join(import.meta.dir, "check-version-sync.ts")], {
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(proc.exitCode ?? 1);
