// updates/checksum.ts — Verify downloaded release files against a published SHA256.
// The checksum comes from the GitHub release, not from the mirror that served the bytes.

import { createHash } from "node:crypto";
import { fetchWithTimeout } from "../foundation/net";
import type { GithubRelease } from "../foundation/types";

export function parseSha256Sums(text: string, fileName: string): string | null {
  const wanted = fileName.replace(/^.*[\\/]/, "");
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{64})\s+\*?(\S.*?)\s*$/);
    if (!match?.[1] || !match[2]) continue;
    const name = match[2].replace(/^.*[\\/]/, "");
    if (name === wanted) return match[1].toLowerCase();
  }
  return null;
}

export function parseSha256Token(text: string): string | null {
  const match = text.trim().match(/\b([a-fA-F0-9]{64})\b/);
  return match?.[1]?.toLowerCase() ?? null;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function readAssetText(url: string): Promise<string | null> {
  const response = await fetchWithTimeout(url, {
    headers: { Accept: "application/octet-stream", "User-Agent": "RikkaHub-PC" },
  });
  if (!response.ok) return null;
  return response.text();
}

/** Look up the checksum GitHub published for this exact release asset. */
export async function fetchPublishedSha256(repo: string, tag: string, fileName: string): Promise<string> {
  const version = tag.replace(/^v/i, "");
  const response = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/tags/v${encodeURIComponent(version)}`, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "RikkaHub-PC" },
  });
  if (!response.ok) {
    throw new Error(`Could not read release v${version} to verify the update (${response.status}). Refusing to install.`);
  }
  const release = (await response.json()) as GithubRelease;
  const assets = release.assets ?? [];
  const sums = assets.find((asset) => /^sha256sums(\.txt)?$/i.test(asset.name ?? ""));
  if (sums?.browser_download_url) {
    const text = await readAssetText(sums.browser_download_url);
    const hex = text ? parseSha256Sums(text, fileName) : null;
    if (hex) return hex;
  }
  const sidecar = assets.find((asset) => (asset.name ?? "").toLowerCase() === `${fileName}.sha256`.toLowerCase());
  if (sidecar?.browser_download_url) {
    const text = await readAssetText(sidecar.browser_download_url);
    const hex = text ? parseSha256Token(text) : null;
    if (hex) return hex;
  }
  throw new Error(`Release v${version} does not publish a SHA256 checksum for ${fileName}. Refusing to install an unverified update.`);
}
