// scripts/sync-dist-assets.ts — Sync static assets (icons/, fonts/) into dist/ after compile
// so portable builds always find brand logos and built-in fonts next to the executable.
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..", "..");
const distDir = join(repoRoot, "dist");

for (const assetDir of ["icons", "fonts"] as const) {
  const src = join(repoRoot, assetDir);
  const dest = join(distDir, assetDir);
  if (!existsSync(src)) continue; // skip if repo asset dir is missing
  mkdirSync(dest, { recursive: true });
  let copied = 0;
  for (const entry of readdirSync(src)) {
    const srcPath = join(src, entry);
    if (!statSync(srcPath).isFile()) continue;
    copyFileSync(srcPath, join(dest, entry));
    copied += 1;
  }
  console.log(`[sync-dist-assets] ${assetDir}: ${copied} files -> ${dest}`);
}
