// api/handlers/media.ts — Media routes (settings/asr-provider/*, settings/tts-provider/*, tts/*, asr/*, images/*)
// Rule: moved verbatim from server.ts routeApi(); TTS/ASR provider contract is frozen.

import type { AsrProvider, TtsProvider } from "../../foundation/types";
import { saveState, state } from "../../persistence/json-store";
import { friendlyRequestError } from "../../foundation/net";
import { cancelAllSystemTts } from "../../tools/platform";
import { unlinkSync } from "node:fs";
import { callImageGeneration } from "../../media/image-gen";
import { defaultAsrProvider, isPcKnownAsrType, normalizeAsrProviders, transcribeAudioWithAsrProvider } from "../../media/asr";
import { DEFAULT_SYSTEM_TTS_ID, defaultTtsProvider, generateSpeechWithTtsProvider, normalizeTtsProviders } from "../../media/tts";
import { TTS_PROVIDER_TYPES } from "../../media/tts-providers/registry";
import { RetryableHttpError } from "../../foundation/retry";
import { extractedTextPath } from "../../files/index";
import { error, json, readJson } from "../request";
import { updateSettings } from "../../app-config";

/**
 * Delete a set of generated images (generatedImages ledger + linked StoredFile + disk bytes + extracted text sidecar).
 * Fixes gap: single delete previously only removed the generatedImages entry, leaking disk bytes and files ledger entries.
 * Consistent with files.ts deletion rule: when deduplicated entries share a path, only delete bytes if no other refs remain.
 * Returns the number of images actually deleted (idempotently skips missing ones).
 */
function deleteGeneratedImagesById(ids: string[]): number {
  const idSet = new Set(ids.map(String));
  const targets = state.generatedImages.filter((image) => idSet.has(image.id));
  if (targets.length === 0) return 0;
  state.generatedImages = state.generatedImages.filter((image) => !idSet.has(image.id));
  for (const target of targets) {
    if (target.fileId == null) continue;
    // Resolve path before removing ledger entry — reversing the order loses the path and leaks bytes.
    const filePath = state.files.find((file) => file.id === target.fileId)?.path;
    state.files = state.files.filter((file) => file.id !== target.fileId);
    if (filePath && !state.files.some((file) => file.path === filePath)) {
      try { unlinkSync(filePath); } catch { /* Missing/locked, ignore */ }
    }
    try { unlinkSync(extractedTextPath(target.fileId)); } catch { /* No sidecar */ }
  }
  saveState();
  return targets.length;
}

export async function handleMediaRoutes(request: Request, _url: URL, path: string): Promise<Response | null> {
  if (path === "settings/asr-provider/detail" && request.method === "POST") {
    const body = await readJson<Partial<AsrProvider>>(request);
    // On create, normalization applies default templates so type must be constrained to locally known types (UI dropdown has 3);
    // on save, body carries the full object and unknown cross-platform types (mimo/step) must pass through unchanged —
    // resetting to openai_realtime here would silently wipe user config on save (backup C4).
    const requested = String(body.type ?? "");
    const type = isPcKnownAsrType(requested) ? requested : requested || "openai_realtime";
    const base = isPcKnownAsrType(type) ? defaultAsrProvider(type) : ({} as Partial<AsrProvider>);
    const providerItem = normalizeAsrProviders([{ ...base, ...body, type, id: String(body.id ?? (base as AsrProvider).id ?? "") }])[0];
    const exists = state.settings.asrProviders.some((item) => item.id === providerItem.id);
    updateSettings({
      ...state.settings,
      asrProviders: exists
        ? state.settings.asrProviders.map((item) => item.id === providerItem.id ? providerItem : item)
        : [providerItem, ...state.settings.asrProviders],
      selectedASRProviderId: state.settings.selectedASRProviderId ?? providerItem.id,
    });
    return json({ status: "ok", provider: providerItem });
  }
  if (path === "settings/asr-provider/select" && request.method === "POST") {
    const body = await readJson<{ id: string }>(request);
    const providerId = String(body.id ?? "");
    if (!state.settings.asrProviders.some((provider) => provider.id === providerId)) return error("ASR provider not found", 404);
    updateSettings({ ...state.settings, selectedASRProviderId: providerId });
    return json({ status: "ok" });
  }
  const asrProviderDelete = path.match(/^settings\/asr-provider\/([^/]+)$/);
  if (asrProviderDelete && request.method === "DELETE") {
    const providerId = decodeURIComponent(asrProviderDelete[1]);
    const asrProviders = state.settings.asrProviders.filter((provider) => provider.id !== providerId);
    updateSettings({
      ...state.settings,
      asrProviders,
      selectedASRProviderId: state.settings.selectedASRProviderId === providerId ? asrProviders[0]?.id ?? null : state.settings.selectedASRProviderId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/asr-provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.asrProviders.map((provider) => [provider.id, provider]));
    const reordered = (body.ids ?? []).map((providerId) => byId.get(providerId)).filter(Boolean) as AsrProvider[];
    for (const provider of state.settings.asrProviders) {
      if (!reordered.some((item) => item.id === provider.id)) reordered.push(provider);
    }
    updateSettings({ ...state.settings, asrProviders: reordered });
    return json({ status: "ok" });
  }

  if (path === "settings/tts-provider/detail" && request.method === "POST") {
    const body = await readJson<Partial<TtsProvider>>(request);
    // Same as ASR: create constrains to locally known types for default templates; save passes unknown cross-platform types through unchanged,
    // never resetting to system here (otherwise saving in Settings wipes config, backup C4).
    const requested = String(body.type ?? "");
    const type = TTS_PROVIDER_TYPES.includes(requested as TtsProvider["type"]) ? requested : requested || "system";
    const base = TTS_PROVIDER_TYPES.includes(type as TtsProvider["type"]) ? defaultTtsProvider(type as TtsProvider["type"]) : ({} as Partial<TtsProvider>);
    const providerItem = normalizeTtsProviders([{ ...base, ...body, type, id: String(body.id ?? (base as TtsProvider).id ?? "") }])[0];
    const exists = state.settings.ttsProviders.some((item) => item.id === providerItem.id);
    updateSettings({
      ...state.settings,
      ttsProviders: exists
        ? state.settings.ttsProviders.map((item) => item.id === providerItem.id ? providerItem : item)
        : [providerItem, ...state.settings.ttsProviders],
      selectedTTSProviderId: state.settings.selectedTTSProviderId ?? providerItem.id,
    });
    return json({ status: "ok", provider: providerItem });
  }
  if (path === "settings/tts-provider/select" && request.method === "POST") {
    const body = await readJson<{ id: string }>(request);
    const providerId = String(body.id ?? "");
    if (!state.settings.ttsProviders.some((provider) => provider.id === providerId)) return error("TTS provider not found", 404);
    updateSettings({ ...state.settings, selectedTTSProviderId: providerId });
    return json({ status: "ok" });
  }
  const ttsProviderDelete = path.match(/^settings\/tts-provider\/([^/]+)$/);
  if (ttsProviderDelete && request.method === "DELETE") {
    const providerId = decodeURIComponent(ttsProviderDelete[1]);
    if (providerId === DEFAULT_SYSTEM_TTS_ID) return error("System TTS provider cannot be deleted", 400);
    const ttsProviders = state.settings.ttsProviders.filter((provider) => provider.id !== providerId);
    updateSettings({
      ...state.settings,
      ttsProviders,
      selectedTTSProviderId: state.settings.selectedTTSProviderId === providerId ? ttsProviders[0]?.id ?? null : state.settings.selectedTTSProviderId,
    });
    return json({ status: "deleted" });
  }
  if (path === "settings/tts-provider/reorder" && request.method === "POST") {
    const body = await readJson<{ ids: string[] }>(request);
    const byId = new Map(state.settings.ttsProviders.map((provider) => [provider.id, provider]));
    const reordered = (body.ids ?? []).map((providerId) => byId.get(providerId)).filter(Boolean) as TtsProvider[];
    for (const provider of state.settings.ttsProviders) {
      if (!reordered.some((item) => item.id === provider.id)) reordered.push(provider);
    }
    updateSettings({ ...state.settings, ttsProviders: reordered });
    return json({ status: "ok" });
  }

  // Cancel all currently-running system-TTS PowerShell processes. Called by the floating
  // play bar's stop button so the "clicked X but Windows TTS keeps speaking" gap closes within
  // ~100 ms. Online-TTS providers don't need cancellation server-side — they're already
  // synchronous request/response, and the client aborts its fetch directly.
  if (path === "tts/cancel" && request.method === "POST") {
    cancelAllSystemTts();
    return json({ status: "ok" });
  }
  if (path === "tts/speech" && request.method === "POST") {
    const body = await readJson<{ text?: string; providerId?: string; speed?: number }>(request);
    const text = String(body.text ?? "").trim();
    if (!text) return error("Text is required", 400);
    try {
      const result = await generateSpeechWithTtsProvider(text, body.providerId, body.speed);
      if (!result.audio) return error("TTS provider returned no audio", 502);
      return new Response(result.audio as BodyInit, {
        headers: {
          "Content-Type": result.mime,
          "Cache-Control": "no-store",
          "X-RikkaHub-TTS-Provider": result.provider.id,
        },
      });
    } catch (err) {
      // §4.3: pass through real HTTP status codes (408/429/5xx...) so client can distinguish retryable errors; non-HTTP errors fall back to 502.
      const status = err instanceof RetryableHttpError && err.statusCode >= 400 && err.statusCode <= 599
        ? err.statusCode
        : 502;
      return error(err instanceof Error ? err.message : String(err), status);
    }
  }

  if (path === "asr/transcribe" && request.method === "POST") {
    const form = await request.formData();
    const file = form.get("audio");
    if (!(file instanceof File)) return error("No audio file uploaded", 400);
    try {
      const text = await transcribeAudioWithAsrProvider(file);
      return json({ status: "ok", text });
    } catch (err) {
      return error(err instanceof Error ? err.message : String(err), 502);
    }
  }

  if (path === "images" && request.method === "GET") {
    return json({ images: state.generatedImages });
  }
  if (path === "images/generate" && request.method === "POST") {
    const body = await readJson<{ prompt: string; numberOfImages?: number; aspectRatio?: string; referenceFileIds?: number[] }>(request);
    if (!String(body.prompt ?? "").trim()) return error("Prompt is required", 400);
    try {
      const images = await callImageGeneration({
        prompt: String(body.prompt).trim(),
        numberOfImages: Number(body.numberOfImages ?? 1),
        aspectRatio: String(body.aspectRatio ?? "square"),
        referenceFileIds: Array.isArray(body.referenceFileIds) ? body.referenceFileIds.map(Number).filter(Number.isFinite) : [],
        // Domain 10-2: abort upstream generation when client cancels/disconnects instead of idling until timeout.
        signal: request.signal,
      });
      return json({ status: "ok", images });
    } catch (err) {
      // Client cancel (AbortError)/disconnect: not a failure; return 499 (same as compaction abort), frontend ignores silently.
      if (err instanceof DOMException && err.name === "AbortError") {
        return error("Client cancelled", 499);
      }
      // No image generation model configured: return 400 to guide configuration, not 502 (which misleads users into thinking upstream is down).
      if (err instanceof Error && err.message.includes("No image generation model configured")) {
        return error(err.message, 400);
      }
      return error(friendlyRequestError(err, state.settings.proxyConfig), 502);
    }
  }
  // Batch delete (multi-select images): atomic single saveState per request; follows same per-image deletion rule (ledger + bytes + sidecar).
  if (path === "images/batch-delete" && request.method === "POST") {
    const body = await readJson<{ ids?: unknown }>(request);
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter((s) => s.trim().length > 0) : [];
    if (ids.length === 0) return error("ids required", 400);
    const deleted = deleteGeneratedImagesById(ids);
    return json({ status: "deleted", deleted });
  }
  const generatedImageDelete = path.match(/^images\/([^/]+)$/);
  if (generatedImageDelete && request.method === "DELETE") {
    const imageId = decodeURIComponent(generatedImageDelete[1]);
    const deleted = deleteGeneratedImagesById([imageId]);
    if (deleted === 0) return error("Image not found", 404);
    return json({ status: "deleted" });
  }
  return null;
}
