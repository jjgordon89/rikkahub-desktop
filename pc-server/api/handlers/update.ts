// api/handlers/update.ts — App update routes (update/check|download|apply|skip)
// Rule: moved verbatim from server.ts routeApi(); GitHub Releases check/download/in-place install preserved.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { GithubRelease } from "../../foundation/types";
import { updatesCacheDir } from "../../foundation/paths";
import { readWithIdleTimeout } from "../../foundation/net";
import { RUNNING_IN_CONTAINER, RUNTIME_PLATFORM } from "../../foundation/platform";
import { compareSemver } from "../../foundation/utils";
import {
  APP_VERSION,
  fetchGithubLatestRelease,
  fetchLatestReleaseFromHtmlRedirect,
  probeCachedInstaller,
  readSkippedVersion,
  UPDATE_R2_BASE,
  writeSkippedVersion,
} from "../../updates/index";
import { fetchPublishedSha256, parseSha256Token, sha256File } from "../../updates/checksum";
import { error, json, readJson, sseHeaders } from "../request";

const UPDATE_REPO = "pyth0nkod3r/rikkahub-desktop";

async function recordVerifiedSha256(path: string, expected: string): Promise<void> {
  const actual = await sha256File(path);
  if (actual !== expected.toLowerCase()) {
    try { unlinkSync(path); } catch { /* remove the rejected download */ }
    throw new Error("Downloaded update does not match the published SHA256 checksum");
  }
  writeFileSync(`${path}.sha256`, `${actual}  ${basename(path)}\n`);
}

export async function handleUpdateRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  // -- Update check / download ---------------------------------------------------
  // Queries GitHub Releases for the latest published release of the PC repo, compares its
  // tag (e.g. "v1.0.1") to APP_VERSION, and returns the diff so the About page can decide
  // whether to prompt the user. Unauthenticated GitHub API is capped at 60 req/hr/IP and
  // can 403 when the user's IP (or anyone behind the same NAT) has been hammering GitHub;
  // when that happens we fall back to scraping the public `github.com/<repo>/releases/latest`
  // redirect, which doesn't hit the API and isn't rate-limited.
  if (path === "update/check" && request.method === "GET") {
    const repo = UPDATE_REPO;

    // Pick release asset for current platform. Naming conventions:
    //   Windows: Rikkahub_<tag>_x64-setup.exe   (NSIS installer, includes exe+web-ui+icons)
    //   Linux:   Rikkahub_<tag>_linux_x64.tar.gz (binary + frontend assets bundled,
    //            since routeStatic reads frontend from disk at runtime rather than embedding it)
    //   macOS:   not yet published — return undefined so frontend directs user to Releases page.
    // Containerized deployments (Docker, etc.) cannot persist binary replacement; return undefined
    // so frontend prompts user to upgrade via docker pull.
    const pickAsset = (assets: NonNullable<GithubRelease["assets"]>): NonNullable<GithubRelease["assets"]>[number] | undefined => {
      if (RUNNING_IN_CONTAINER) return undefined;
      if (RUNTIME_PLATFORM === "linux") {
        return assets.find((a) => /linux[-_]x64.*\.tar\.gz$/i.test(a.name ?? ""));
      }
      if (RUNTIME_PLATFORM === "mac") {
        return assets.find((a) => /\.dmg$/i.test(a.name ?? ""))
          ?? assets.find((a) => /(?:macos|darwin|mac)[-_]x64/i.test(a.name ?? ""));
      }
      return assets.find((a) => /x64[-_]setup\.exe$/i.test(a.name ?? ""))
        ?? assets.find((a) => /\.exe$/i.test(a.name ?? ""));
    };

    // Fallback when API is unavailable (rate limit): construct asset URL from naming convention.
    const predictAssetName = (tag: string): string =>
      RUNTIME_PLATFORM === "linux" ? `Rikkahub_${tag}_linux_x64.tar.gz`
      : RUNTIME_PLATFORM === "mac" ? `Rikkahub_${tag}_mac_x64.dmg`
      : `Rikkahub_${tag}_x64-setup.exe`;

    // Helper: build the JSON response for a given release tag + metadata, apply skip logic.
    const buildResponse = async (fields: Record<string, unknown>) => {
      const latest = String(fields.latest ?? "");
      const isNewer = compareSemver(latest, APP_VERSION) > 0;
      const skipped = readSkippedVersion();
      fields.current = APP_VERSION;
      fields.isNewer = isNewer;
      fields.isSkipped = isNewer && latest === skipped;
      fields.platform = RUNTIME_PLATFORM;
      fields.containerized = RUNNING_IN_CONTAINER;
      // Cache probing only applies to Windows (.exe installer can launch directly). On Linux, download must extract
      // tar.gz to get the binary path for apply, so cached tar.gz cannot be applied directly — skip.
      if (!RUNNING_IN_CONTAINER && RUNTIME_PLATFORM === "win") {
        fields.cachedInstallerPath = await probeCachedInstaller(String(fields.fileName ?? ""), latest, isNewer && !fields.isSkipped);
      }
      // Windows downloads use R2 mirror (fast globally, same origin as website); fileName is the R2 object key.
      // Linux has no prebuilt package on R2; keep direct GitHub Release link.
      if (!RUNNING_IN_CONTAINER && RUNTIME_PLATFORM === "win" && String(fields.fileName ?? "")) {
        fields.downloadUrl = `${UPDATE_R2_BASE}/${fields.fileName}`;
      }
      return json(fields);
    };

    // Step 1: Use the rate-limit-free HTML redirect (HEAD to github.com/releases/latest)
    // to discover the latest version tag. This never hits api.github.com so it never
    // 403s — even when the user's IP has exhausted the 60 req/hr unauthenticated quota.
    try {
      const redirect = await fetchLatestReleaseFromHtmlRedirect(repo);
      const isNewer = compareSemver(redirect.tag, APP_VERSION) > 0;

      // If no update available, return immediately — zero API calls.
      if (!isNewer) {
        return await buildResponse({
          latest: redirect.tag,
          title: "",
          notes: "",
          htmlUrl: redirect.htmlUrl,
          downloadUrl: "",
          fileName: "",
          size: 0,
          source: "redirect",
        });
      }

      // Step 2: There IS a newer version. Try the GitHub API for full release details
      // (release notes, asset URLs, etc.). If the API is rate-limited, fall back to
      // predicting the asset URL from the naming convention.
      try {
        const release = await fetchGithubLatestRelease(repo);
        const tag = (release.tag_name ?? "").replace(/^v/i, "");
        const assets = release.assets ?? [];
        const installer = pickAsset(assets);
        return await buildResponse({
          latest: tag,
          title: release.name ?? release.tag_name ?? "",
          notes: release.body ?? "",
          htmlUrl: release.html_url ?? redirect.htmlUrl,
          downloadUrl: installer?.browser_download_url ?? "",
          fileName: installer?.name ?? "",
          size: installer?.size ?? 0,
          source: "api",
        });
      } catch {
        // API failed (rate limit etc.) — use the version from redirect + predicted asset URL.
        // Do not predict URL for containers or macOS (no release artifact); let frontend guide manual update.
        if (RUNNING_IN_CONTAINER || RUNTIME_PLATFORM === "mac") {
          return await buildResponse({
            latest: redirect.tag,
            title: `v${redirect.tag}`,
            notes: "",
            htmlUrl: redirect.htmlUrl,
            downloadUrl: "",
            fileName: "",
            size: 0,
            source: "redirect",
          });
        }
        const fileName = predictAssetName(redirect.tag);
        return await buildResponse({
          latest: redirect.tag,
          title: `v${redirect.tag}`,
          notes: "",
          htmlUrl: redirect.htmlUrl,
          downloadUrl: `https://github.com/${repo}/releases/download/v${redirect.tag}/${fileName}`,
          fileName,
          size: 0,
          source: "redirect",
        });
      }
    } catch {
      // Both redirect and API failed — very rare (network down, DNS failure, etc.)
      return error("Update check failed: unable to connect to GitHub. Please check your network connection.", 502);
    }
  }
  // Downloads a release asset to the temp dir's rikkahub-updates subfolder and returns the
  // local path. Windows: the UI then asks the Tauri shell to launch the .exe installer.
  // Linux: the UI calls update/apply to swap the running binary. The user explicitly confirms
  // the restart so we don't race a process that's about to be replaced.
  if (path === "update/download" && request.method === "POST") {
    // Streaming download: text/event-stream response, writes to disk while pushing progress events, then done (with
    // local path) or error. Frontend reads via fetch + ReadableStream — previously arrayBuffer buffered everything
    // before returning, leaving the progress bar frozen during download.
    let body: { url?: string; fileName?: string; version?: string };
    try {
      body = await readJson<{ url?: string; fileName?: string; version?: string }>(request);
    } catch {
      return error("Invalid request body", 400);
    }
    const version = String(body.version ?? "").trim();
    if (!version) return error("Missing update version", 400);
    const url = String(body.url ?? "").trim();
    if (!/^https:\/\//i.test(url)) return error("Invalid download URL", 400);
    // Only allow GitHub and our R2 mirror to reduce tampered-URL attack surface.
    // Batch 2 R5-5: R2 previously matched any pub-[a-f0-9]+.r2.dev bucket —
    // combined with probeCachedInstaller treating any versioned .exe as a cached installer, an authorized
    // client could trick it into downloading an arbitrary exe as an install candidate. Tightened to
    // the exact host of UPDATE_R2_BASE.
    const host = (() => {
      try {
        return new URL(url).host.toLowerCase();
      } catch {
        return "";
      }
    })();
    const r2Host = new URL(UPDATE_R2_BASE).host.toLowerCase();
    if (host !== "github.com" && host !== r2Host && !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.githubusercontent\.com$/.test(host)) {
      return error(`Refusing to download from untrusted host: ${host}`, 400);
    }
    const sanitized = String(body.fileName ?? "").replace(/[^A-Za-z0-9._\-]/g, "") || "rikkahub-update";
    // Windows: launch_installer only accepts .exe (lib.rs path check); Linux: asset is tar.gz, keep original name.
    const fileName = RUNTIME_PLATFORM === "win"
      ? (/\.exe$/i.test(sanitized) ? sanitized : `${sanitized}.exe`)
      : sanitized;
    mkdirSync(updatesCacheDir, { recursive: true });
    const targetPath = join(updatesCacheDir, fileName);

    // Batch 2 R5-5: add cancel handling to download stream. Previously client disconnect only stopped the loop when
    // enqueue threw, leaving Bun's file writer unclosed and partial files/handles until GC. Now:
    //   cancel -> abort upstream fetch -> read loop throws AbortError -> finally cleans up.
    // Partial files must be deleted: probeCachedInstaller treats any versioned .exe with size>0 as a
    // ready-to-install cached installer, so leftovers would be offered as complete on next update check.
    const abort = new AbortController();
    const stream = new ReadableStream({
      async start(controller) {
        const encoder = new TextEncoder();
        const send = (obj: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
          } catch { /* Client disconnected (cancel fired), drop event */ }
        };
        let writer: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null = null;
        let downloadComplete = false;
        try {
          // Topic 7: download stream idle watchdog. If CDN stalls silently (TCP open, no bytes), without a cap
          // header wait or reader.read() hangs forever, freezing the progress bar with no error.
          // On timeout, catch pushes error event, aborts connection, and finally removes the partial file.
          const res = await readWithIdleTimeout(
            () => fetch(url, { redirect: "follow", headers: { "User-Agent": "RikkaHub-PC" }, signal: abort.signal }),
            30_000,
            "Download connection timed out: no response from server within 30s",
          );
          if (!res.ok || !res.body) {
            // D2 (audit): guard error body read with watchdog too — if server stalls after non-2xx headers,
            // res.text() hangs forever. Treat timeout/failure as empty text.
            const text = res.ok
              ? "no response body"
              : await readWithIdleTimeout(() => res.text(), 10_000, "error body timeout").catch(() => "");
            send({ type: "error", message: `Download failed: ${res.status} ${String(text).slice(0, 200)}` });
            return;
          }
          const total = Number(res.headers.get("content-length") || 0);
          const reader = res.body.getReader();
          writer = Bun.file(targetPath).writer();
          let received = 0;
          while (true) {
            const { done, value } = await readWithIdleTimeout(
              () => reader.read(),
              60_000,
              "Download stalled: no data received for 60s, aborted (network or mirror error, please retry)",
            );
            if (done) break;
            await writer.write(value);
            received += value.length;
            const percent = total > 0 ? Math.round((received / total) * 100) : 0;
            send({ type: "progress", loaded: received, total, percent });
          }
          await writer.end();
          writer = null;
          const expectedSha256 = await fetchPublishedSha256(UPDATE_REPO, version, fileName);
          await recordVerifiedSha256(targetPath, expectedSha256);
          downloadComplete = true;

          if (RUNTIME_PLATFORM === "win") {
            // targetPath points to the .exe installer; frontend hands it to Tauri launch_installer.
            send({ type: "done", path: targetPath, size: received });
            return;
          }
          // Linux: downloaded tar.gz (binary + frontend assets); extract and return inner binary path
          // so update/apply can replace it along with sibling web-ui.
          const extractBase = fileName.replace(/\.tar\.gz$/i, "") || "rikkahub-pc";
          const extractDir = join(updatesCacheDir, `extracted-${extractBase}`);
          try { rmSync(extractDir, { recursive: true, force: true }); } catch { /* Clean up previous extraction leftover */ }
          mkdirSync(extractDir, { recursive: true });
          const tar = Bun.spawnSync(["tar", "xzf", targetPath, "-C", extractDir]);
          if (tar.exitCode !== 0) {
            send({ type: "error", message: `Failed to extract update package: ${tar.stderr?.toString().trim() || `tar exited ${tar.exitCode}`}` });
            return;
          }
          // Expected extracted layout: extractDir/rikkahub-pc/rikkahub-pc (+ extractDir/rikkahub-pc/web-ui/)
          const innerExe = join(extractDir, "rikkahub-pc", "rikkahub-pc");
          if (!existsSync(innerExe) || statSync(innerExe).size === 0) {
            send({ type: "error", message: "Executable not found after extraction (invalid update package structure)" });
            return;
          }
          try { chmodSync(innerExe, 0o755); } catch { /* best-effort */ }
          const innerHash = await sha256File(innerExe);
          writeFileSync(`${innerExe}.sha256`, `${innerHash}  ${basename(innerExe)}\n`);
          send({ type: "done", path: innerExe, size: received });
        } catch (err) {
          // Underlying fetch may still be pending after watchdog timeout (race cannot cancel promises); abort explicitly.
          try { abort.abort(); } catch { /* Already aborted or not started */ }
          send({ type: "error", message: err instanceof Error ? err.message : String(err) });
        } finally {
          if (writer) {
            try { await writer.end(); } catch { /* Best-effort close handle */ }
          }
          if (!downloadComplete) {
            try { unlinkSync(targetPath); } catch { /* May not have been created yet */ }
          }
          try { controller.close(); } catch { /* Stream already closed after cancel */ }
        }
      },
      cancel() {
        abort.abort();
      },
    });
    return new Response(stream, { headers: sseHeaders({ "Cache-Control": "no-store" }) });
  }
  // Linux only: replace current app directory in-place with newly downloaded & extracted version (binary + frontend).
  // download extracted tar.gz to <tmp>/rikkahub-updates/extracted-*/rikkahub-pc/ containing the new
  // binary and web-ui. Here we:
  //   1. Atomically replace web-ui via staging + rename (routeStatic re-reads per request, effective immediately)
  //   2. Rename new binary over running binary (allowed on Linux; old process keeps old inode until exit)
  // After replacement, frontend prompts user to restart; systemd Restart=always restarts automatically.
  //
  // Windows uses Tauri NSIS installer, macOS does not support in-place updates — both rejected here. Docker too
  // (container rebuild loses replacement; use docker pull).
  if (path === "update/apply" && request.method === "POST") {
    if (RUNTIME_PLATFORM !== "linux") return error("In-place update is only supported on Linux", 400);
    if (RUNNING_IN_CONTAINER) return error("In-place update is not supported in containers; upgrade via docker pull", 400);
    try {
      const body = await readJson<{ path?: string }>(request);
      const srcExe = String(body.path ?? "").trim();
      if (!srcExe) return error("Missing update file path", 400);
      const resolvedSrcExe = resolve(srcExe);
      if (!existsSync(resolvedSrcExe)) return error("Update file does not exist", 404);
      if (statSync(resolvedSrcExe).size === 0) return error("Update file is empty", 400);

      // Security: srcExe must reside under our trusted update directory (where download extracts), otherwise a crafted
      // request could copy an arbitrary file onto the executable path.
      const updatesDir = resolve(updatesCacheDir);
      const rel = relative(updatesDir, resolvedSrcExe);
      if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
        return error("Update file path is outside the trusted directory", 400);
      }
      const published = parseSha256Token(existsSync(`${resolvedSrcExe}.sha256`) ? readFileSync(`${resolvedSrcExe}.sha256`, "utf8") : "");
      const actual = await sha256File(resolvedSrcExe);
      if (!published || actual !== published) {
        return error("Update checksum does not match. Refusing to install.", 400);
      }

      const currentExe = resolve(process.execPath);
      const currentAppDir = dirname(currentExe);
      if (!existsSync(currentExe)) return error(`Invalid current executable path: ${currentExe}`, 500);

      // New app dir = extracted rikkahub-pc/ (sibling of new binary, contains new web-ui).
      const newAppDir = dirname(resolvedSrcExe);

      // ── 1. Replace bundled asset directories (web-ui / icons / fonts) ──
      // Copy to .<name>.new then atomically rename over. cp failure is non-fatal (new release may not touch it): log
      // warning and continue — avoid blocking the update over minor asset issues; but mid-swap rename failure means
      // the old dir was moved and state is uncertain, so roll back. Return value distinguishes both for caller:
      // web-ui swap failure aborts update (mismatched binary/frontend after restart);
      // icons/fonts are bundled brand icons/fonts since 8-5; failure degrades display without blocking.
      const swapAppResourceDir = (name: string): "ok" | "copy_failed" | "swap_failed" => {
        const currentDir = join(currentAppDir, name);
        const newDir = join(newAppDir, name);
        if (!existsSync(newDir)) return "ok"; // Package omits this directory (older release): skip
        const staging = join(currentAppDir, `.${name}.new`);
        const bak = join(currentAppDir, `.${name}.bak`);
        try {
          if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
          const cp = Bun.spawnSync(["cp", "-r", newDir, staging]);
          if (cp.exitCode !== 0) {
            console.warn(`[update/apply] cp ${name} to staging failed:`, cp.stderr?.toString().trim());
            return "copy_failed";
          }
          if (existsSync(currentDir)) {
            if (existsSync(bak)) rmSync(bak, { recursive: true, force: true });
            try { renameSync(currentDir, bak); } catch { /* First install may have no existing directory */ }
            try {
              renameSync(staging, currentDir);
              try { rmSync(bak, { recursive: true, force: true }); } catch { /* */ }
            } catch (swapErr) {
              console.warn(`[update/apply] ${name} swap failed, rolling back:`, swapErr);
              try { if (existsSync(bak)) renameSync(bak, currentDir); } catch { /* */ }
              return "swap_failed";
            }
          } else {
            // No existing directory (unusual or older deploy); move staging directly into place.
            renameSync(staging, currentDir);
          }
          return "ok";
        } catch (err) {
          console.warn(`[update/apply] ${name} update skipped:`, err);
          return "copy_failed";
        }
      };

      if (swapAppResourceDir("web-ui") === "swap_failed") {
        return error("Failed to replace frontend assets; update aborted", 500);
      }
      swapAppResourceDir("icons");
      swapAppResourceDir("fonts");

      // ── 2. Backup + atomic binary replacement ──────────────────────────
      // Must satisfy two Linux constraints simultaneously:
      //   (a) currentExe is running: Linux forbids write/open (ETXTBSY), but same-filesystem
      //       rename(2) can replace it — rename only updates the dir entry, keeping the old inode until exit,
      //       and next launch runs the new version. Standard Linux self-update pattern.
      //   (b) Downloaded binary in /tmp is often on a different filesystem than install dir (/home/...), so cross-device
      //       rename fails with EXDEV.
      // Old "rename(src->dst) fallback copy" hit both: cross-device rename -> EXDEV,
      // fallback copy -> ETXTBSY (running). Fix: copy to temp file in install dir
      // (cross-device copy to new file avoids ETXTBSY), then same-fs rename over current
      // binary (avoids EXDEV and replaces running binary). Same staging+rename pattern as web-ui.
      // 
      const backupPath = `${currentExe}.bak`;
      try {
        if (existsSync(backupPath)) unlinkSync(backupPath);
        copyFileSync(currentExe, backupPath);
      } catch (backupErr) {
        console.warn("[update/apply] binary backup skipped:", backupErr);
      }
      const stagingExe = `${currentExe}.new`;
      try {
        copyFileSync(resolvedSrcExe, stagingExe);
        try { chmodSync(stagingExe, 0o755); } catch { /* */ }
        renameSync(stagingExe, currentExe);
      } catch (swapErr) {
        try { if (existsSync(stagingExe)) unlinkSync(stagingExe); } catch { /* */ }
        console.warn("[update/apply] binary swap failed:", swapErr);
        return error(`Failed to replace binary: ${swapErr instanceof Error ? swapErr.message : String(swapErr)}`, 500);
      }

      return json({ status: "ok", exePath: currentExe, backupPath: existsSync(backupPath) ? backupPath : null, needRestart: true });
    } catch (err) {
      return error(`Failed to apply update: ${err instanceof Error ? err.message : String(err)}`, 500);
    }
  }
  if (path === "update/skip" && request.method === "POST") {
    const body = await readJson<{ version?: string }>(request);
    const version = String(body.version ?? "").trim().replace(/^v/i, "");
    if (!version) return error("Missing version", 400);
    writeSkippedVersion(version);
    return json({ status: "ok", skipped: version });
  }
  return null;
}
