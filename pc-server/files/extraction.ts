// files/extraction.ts — Topic 4: subprocess orchestration (parent) + worker mode (child) for document extraction.
// Uses ephemeral subprocesses for wasm memory release, crash isolation, killable hangs, and per-page progress.
// Self-spawns with RIKKAHUB_EXTRACT_WORKER=1 so server.ts branches before locking dataDir or binding ports.

import { existsSync } from "node:fs";
import process from "node:process";
import type { StoredFile } from "../foundation/types";
import {
  extractStoredFileText,
  extractedTextPath,
  isExtractableDocument,
  writeExtractedTextSidecar,
} from "./index";

export type ExtractionState = "pending" | "done" | "empty" | "failed" | "none";

export interface ExtractionStatus {
  status: ExtractionState;
  /** Per-page PDF progress (other formats jump directly from pending to terminal state). */
  done: number | null;
  total: number | null;
}

// Read subprocess stream via getReader() to avoid ReadableStream async-iterator type conflicts.
async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

// ── Parent: task registry & concurrency pump ───────────────────────────────
//
// In-memory registry states: pending (queued/running), done (sidecar written), empty (no text),
// failed (crashed/timed out; not auto-retried within the same process).
const registry = new Map<number, { status: "pending" | "done" | "empty" | "failed"; done?: number; total?: number }>();
const queue: StoredFile[] = [];
let activeCount = 0;
// Max concurrency 2 (CPU-bound); excess tasks stay queued as pending.
const MAX_CONCURRENT_EXTRACTIONS = 2;
// Stall timeout: kill after 5 minutes without progress (allows huge PDFs that keep advancing).
const STALL_TIMEOUT_MS = 5 * 60_000;

/** Fire-and-forget background extraction entry; writes sidecar cache for subsequent requests. */
export function ensureExtractedTextAsync(entry: StoredFile): void {
  if (!isExtractableDocument(entry)) return;
  if (registry.has(entry.id)) return;
  if (existsSync(extractedTextPath(entry.id))) {
    registry.set(entry.id, { status: "done" });
    return;
  }
  registry.set(entry.id, { status: "pending" });
  queue.push(entry);
  pump();
}

/** Query extraction status (for files/:id/extraction); auto-restarts if sidecar is missing after restart. */
export function getExtractionStatus(entry: StoredFile): ExtractionStatus {
  if (!isExtractableDocument(entry)) return { status: "none", done: null, total: null };
  const current = registry.get(entry.id);
  if (current) {
    return { status: current.status, done: current.done ?? null, total: current.total ?? null };
  }
  if (existsSync(extractedTextPath(entry.id))) return { status: "done", done: null, total: null };
  ensureExtractedTextAsync(entry);
  return { status: "pending", done: null, total: null };
}

function pump(): void {
  while (activeCount < MAX_CONCURRENT_EXTRACTIONS && queue.length > 0) {
    const entry = queue.shift();
    if (!entry) break;
    activeCount += 1;
    void runExtractionChild(entry).finally(() => {
      activeCount -= 1;
      pump();
    });
  }
}

async function runExtractionChild(entry: StoredFile): Promise<void> {
  const t0 = Date.now();
  let result: "ok" | "empty" | null = null;
  try {
    const child = Bun.spawn({
      cmd: [process.execPath, ...process.argv.slice(1)],
      env: {
        ...process.env,
        RIKKAHUB_EXTRACT_WORKER: "1",
        RIKKAHUB_EXTRACT_FILE_ID: String(entry.id),
        RIKKAHUB_EXTRACT_PATH: entry.path,
        RIKKAHUB_EXTRACT_NAME: entry.fileName,
        RIKKAHUB_EXTRACT_MIME: entry.mime,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let killedForStall = false;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        killedForStall = true;
        try { child.kill(); } catch { /* already exited */ }
      }, STALL_TIMEOUT_MS);
    };
    armStallTimer();

    // Collect up to 4KB of stderr for failure diagnostics.
    let stderrText = "";
    const stderrDone = (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of streamChunks(child.stderr)) {
        if (stderrText.length < 4096) stderrText += decoder.decode(chunk, { stream: true });
      }
    })();

    const decoder = new TextDecoder();
    let lineBuffer = "";
    for await (const chunk of streamChunks(child.stdout)) {
      armStallTimer();
      lineBuffer += decoder.decode(chunk, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = lineBuffer.indexOf("\n")) >= 0) {
        const line = lineBuffer.slice(0, newlineIdx).trim();
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        if (line.startsWith("EXTRACT_PROGRESS ")) {
          const [doneRaw, totalRaw] = line.slice("EXTRACT_PROGRESS ".length).split(" ");
          const done = Number(doneRaw);
          const total = Number(totalRaw);
          if (Number.isFinite(done) && Number.isFinite(total)) {
            registry.set(entry.id, { status: "pending", done, total });
          }
        } else if (line.startsWith("EXTRACT_RESULT ")) {
          result = line.includes(" ok") ? "ok" : "empty";
        }
      }
    }
    const exitCode = await child.exited;
    if (stallTimer) clearTimeout(stallTimer);
    await stderrDone.catch(() => { /* ignore stderr read errors */ });

    if (exitCode === 0 && result === "ok" && existsSync(extractedTextPath(entry.id))) {
      registry.set(entry.id, { status: "done" });
      console.log(`[extract] ${entry.fileName} done in ${Date.now() - t0}ms`);
    } else if (exitCode === 0 && result === "empty") {
      registry.set(entry.id, { status: "empty" });
      console.log(`[extract] ${entry.fileName} produced no text (scanned/unsupported)`);
    } else {
      registry.set(entry.id, { status: "failed" });
      const reason = killedForStall ? `stalled >${STALL_TIMEOUT_MS}ms, killed` : `exit ${exitCode}`;
      console.warn(`[extract] ${entry.fileName} failed (${reason}) ${stderrText.slice(0, 1000)}`);
    }
  } catch (err) {
    registry.set(entry.id, { status: "failed" });
    console.warn(`[extract] ${entry.fileName} spawn failed:`, err);
  }
}

// ── Child: worker mode ─────────────────────────────────────────────────────

/** Called at server.ts entry before lock/port bind. Returns true if running as extraction worker. */
export async function maybeRunExtractionWorker(): Promise<boolean> {
  if (process.env.RIKKAHUB_EXTRACT_WORKER !== "1") return false;
  const fileId = Number(process.env.RIKKAHUB_EXTRACT_FILE_ID);
  const entry: StoredFile = {
    id: fileId,
    path: process.env.RIKKAHUB_EXTRACT_PATH ?? "",
    fileName: process.env.RIKKAHUB_EXTRACT_NAME ?? "",
    mime: process.env.RIKKAHUB_EXTRACT_MIME ?? "application/octet-stream",
    size: 0,
  };
  try {
    if (!Number.isFinite(fileId) || !entry.path || !existsSync(entry.path)) {
      throw new Error(`invalid extraction task: id=${process.env.RIKKAHUB_EXTRACT_FILE_ID} path=${entry.path}`);
    }
    let lastPrintMs = 0;
    const text = await extractStoredFileText(entry, (done, total) => {
      // Throttle per-page progress callbacks to 200ms.
      const now = Date.now();
      if (done !== total && now - lastPrintMs < 200) return;
      lastPrintMs = now;
      console.log(`EXTRACT_PROGRESS ${done} ${total}`);
    });
    if (text) {
      writeExtractedTextSidecar(fileId, text);
      console.log(`EXTRACT_RESULT ok ${text.length}`);
    } else {
      console.log("EXTRACT_RESULT empty");
    }
  } catch (err) {
    console.error("[extract-worker] failed:", err);
    process.exitCode = 1;
  }
  return true;
}
