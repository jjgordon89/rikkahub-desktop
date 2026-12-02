// updates/index.ts — App update checks and downloads
// Rule: handles version checks, download sources, and cache scanning; no business state dependencies.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseSha256Token, sha256File } from "./checksum";
import { fetchWithTimeout } from "../foundation/net";
import { join } from "node:path";
import { skipVersionPath, updatesCacheDir } from "../foundation/paths";
import type { GithubRelease } from "../foundation/types";

// fast globally (GitHub Releases often need a proxy in CN). Windows uses R2 (Rikkahub_<tag>_x64-setup.exe);
// Linux has no prebuilt R2 package and still uses direct GitHub Release links.
export const UPDATE_R2_BASE = "https://pub-d26eee7d911c4bab937ebe1729a4cefe.r2.dev";

export function readSkippedVersion(): string {
  try { return readFileSync(skipVersionPath, "utf-8").trim(); } catch { return ""; }
}
export function writeSkippedVersion(version: string) {
  try { writeFileSync(skipVersionPath, version.trim()); } catch { /* best-effort */ }
}

// Single entry point to bump version: `bun run version:bump <x.y.z>` (scripts/bump-version.ts),
// which syncs this file + tauri.conf.json + Cargo.toml together; do not edit one manually (CI's
// check-version-sync.ts will fail). Update checks compare this against the GitHub release tag,
// and the About page displays it as-is.
export const APP_VERSION = "2.0.0-agent.1";

export async function fetchGithubLatestRelease(repo: string): Promise<GithubRelease> {
  const res = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "RikkaHub-PC" },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub ${res.status}: ${text.slice(0, 300)}`);
  }
  return (await res.json()) as GithubRelease;
}

// Anonymous fallback when api.github.com refuses. github.com/<repo>/releases/latest is a
// regular HTML page that 302-redirects to /releases/tag/v<latest>. We follow the redirect
// manually and pull the tag out of the Location header. No API, no rate limit, no token.
export async function fetchLatestReleaseFromHtmlRedirect(repo: string): Promise<{ tag: string; htmlUrl: string }> {
  const url = `https://github.com/${repo}/releases/latest`;
  const res = await fetchWithTimeout(url, {
    method: "HEAD",
    redirect: "manual",
    headers: { "User-Agent": "RikkaHub-PC" },
  });
  // GitHub returns 302 with Location: /<owner>/<repo>/releases/tag/v<tag> on success.
  const location = res.headers.get("location") ?? "";
  if (!location) {
    throw new Error(`No redirect from ${url} (status ${res.status})`);
  }
  const match = location.match(/\/releases\/tag\/v?([^/?#]+)/i);
  if (!match) {
    throw new Error(`Unrecognized release redirect target: ${location}`);
  }
  const tag = match[1].replace(/^v/i, "");
  const absoluteHtmlUrl = location.startsWith("http") ? location : `https://github.com${location}`;
  return { tag, htmlUrl: absoluteHtmlUrl };
}

// Look for a previously-downloaded installer for this exact version in the temp dir so the
// UI can offer "Install Now" without re-downloading. Matched first by canonical filename, then
// by any *.exe whose name embeds the version tag (tolerates users moving/renaming files).
// Returns null if isNewer is false (don't surface stale installers).
//
// Windows only (filtered by platform in buildResponse): Linux updates are tar.gz archives that must be
// extracted before applying, so Linux re-downloads and extracts each time (see update/download).
async function cachedInstallerMatchesChecksum(path: string): Promise<boolean> {
  if (!existsSync(path) || statSync(path).size === 0) return false;
  const sidecar = `${path}.sha256`;
  if (!existsSync(sidecar)) return false;
  const expected = parseSha256Token(readFileSync(sidecar, "utf8"));
  if (!expected) return false;
  return (await sha256File(path)) === expected;
}

export async function probeCachedInstaller(fileName: string, tag: string, isNewer: boolean): Promise<string | null> {
  if (!isNewer || !fileName) return null;
  try {
    const tmpDir = updatesCacheDir;
    if (!existsSync(tmpDir)) return null;
    const canonical = join(tmpDir, fileName);
    if (await cachedInstallerMatchesChecksum(canonical)) return canonical;
    for (const entry of readdirSync(tmpDir)) {
      if (!/\.exe$/i.test(entry)) continue;
      if (tag && !entry.includes(tag)) continue;
      const candidate = join(tmpDir, entry);
      try {
        if (await cachedInstallerMatchesChecksum(candidate)) return candidate;
      } catch { /* ignore */ }
    }
  } catch (cacheErr) {
    console.warn("[update/check] cache scan failed:", cacheErr);
  }
  return null;
}
