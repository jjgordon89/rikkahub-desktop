// media/image-gen.ts — Image generation (OpenAI images API / Gemini, disk persistence & metadata ledger)
// Rule: handles image generation requests and state.generatedImages / files persistence, not routing.
// Request logs temporarily go through ../server addLog (converge when api/ is split in 3.5).

import { readFileSync, statSync } from "node:fs";
import { bumpAnalyticsImgCount } from "../app-config/analytics";
import { fetchWithTimeout } from "../foundation/net";
import { join } from "node:path";
import type { GeneratedImage, JsonValue, Model, Provider, StoredFile } from "../foundation/types";
import { filesDir } from "../foundation/paths";
import { saveState, state } from "../persistence/json-store";
import {
  applyModelCustomBody,
  applyModelRequestHeaders,
  customBodyEntriesForForm,
  customFormValue,
  findModel,
  jsonBody,
  textBody,
} from "../model-providers";
import { hostOfProvider } from "../inference-engine/message-builder";
import { modelExists } from "../conversations/auxiliary";
import { resolveProviderAuthForProvider } from "../model-providers/auth";
import { addLog } from "../api/logs";

// 6-2: image providers often take minutes (especially batch/high-res), so default 30s kills them; 5-minute hard cap prevents hangs.
const IMAGE_GEN_TIMEOUT_MS = 300_000;

function imageSize(aspectRatio: string) {
  switch (aspectRatio) {
    case "landscape":
      return { openai: "1536x1024", google: "16:9" };
    case "portrait":
      return { openai: "1024x1536", google: "9:16" };
    default:
      return { openai: "1024x1024", google: "1:1" };
  }
}

// Grok image gen does not support size (x.ai images API returns 400 if size is sent). Omit when matching
// x.ai host or model name containing grok. Host is matched strictly via hostOfProvider —
// substring matching "x.ai" on baseUrl would misclassify relay domains like "xxx-max.ai" as Grok.
export function isGrokImageHost(base: string, modelId: string): boolean {
  const host = hostOfProvider({ baseUrl: base } as Provider).toLowerCase();
  return host === "x.ai" || host.endsWith(".x.ai") || modelId.toLowerCase().includes("grok");
}

// Omit size if empty or "auto" (use server default). Current callers pass
// concrete values for the three presets; this reserves a zero-cost path for future custom resolution input.
export function wantsImageSize(size: string): boolean {
  return size.trim() !== "" && size.toLowerCase() !== "auto";
}

// OpenRouter has no /images/edits endpoint; image editing uses /images/generations with
// input_references for reference images. Host check shares hostOfProvider parsing with
// orchestrator's session_id injection instead of duplicating contains checks.
export function isOpenRouterImageHost(base: string): boolean {
  return hostOfProvider({ baseUrl: base } as Provider).toLowerCase() === "openrouter.ai";
}

// OpenRouter edit request body (data-URL form, aligned with Android editImageWithInputReferences):
// model/prompt/n + input_references[{type:"image_url",image_url:{url:data:...}}].
// size uses the same Grok/auto omission rule.
export function openRouterImageEditBody(input: {
  modelId: string;
  prompt: string;
  count: number;
  size: string;
  references: { data: Buffer; mime: string }[];
}): Record<string, JsonValue> {
  const body: Record<string, JsonValue> = { model: input.modelId, prompt: input.prompt, n: input.count };
  if (wantsImageSize(input.size) && !isGrokImageHost("", input.modelId)) body.size = input.size;
  body.input_references = input.references.map((ref) => ({
    type: "image_url",
    image_url: { url: `data:${ref.mime || "image/png"};base64,${ref.data.toString("base64")}` },
  }));
  return body;
}

function imageFileExtension(mime: string) {
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";
  if (mime.includes("webp")) return ".webp";
  return ".png";
}

// Aligned with Android toImageMimeType: output_format -> MIME.
function imageFormatToMime(format: string | undefined): string {
  const f = (format ?? "").toLowerCase();
  if (f === "jpg" || f === "jpeg") return "image/jpeg";
  if (f === "webp") return "image/webp";
  return "image/png";
}

// Aligned with Android OpenAIProvider.parseImageResponse / downloadImageAsBase64:
// Prefer b64_json per data item (derive MIME from output_format); otherwise fetch url,
// download image, base64-encode it, and use response Content-Type as MIME.
// Compatible with OpenAI-compatible proxies (e.g. Tencent COS) that only return url without b64_json.
async function parseImageDataItem(
  item: Record<string, JsonValue> | undefined,
  defaultFormat: string,
): Promise<{ data: string; mime: string } | null> {
  if (!item || typeof item !== "object") return null;
  const b64 = String(item.b64_json ?? "");
  if (b64) {
    const format = typeof item.output_format === "string" ? item.output_format : defaultFormat;
    return { data: b64, mime: imageFormatToMime(format) };
  }
  const url = String(item.url ?? "");
  if (!url) return null;
  const dlResp = await fetchWithTimeout(url, { timeoutMs: 120_000 });
  if (!dlResp.ok) throw new Error(`Failed to download generated image: ${dlResp.status}`);
  const buf = Buffer.from(await dlResp.arrayBuffer());
  const contentType = dlResp.headers.get("content-type")?.split(";")[0]?.trim();
  return { data: buf.toString("base64"), mime: contentType || imageFormatToMime(defaultFormat) };
}

async function saveGeneratedImage(
  data: string,
  mime: string,
  prompt: string,
  model: Model,
  type: GeneratedImage["type"],
  sourceFileIds: number[] = [],
) {
  const fileId = state.nextFileId++;
  const fileName = `generated-${Date.now()}-${fileId}${imageFileExtension(mime)}`;
  const target = join(filesDir, fileName);
  await Bun.write(target, Buffer.from(data, "base64"));
  const fileEntry: StoredFile = { id: fileId, path: target, fileName, mime, size: statSync(target).size };
  state.files.push(fileEntry);
  const generated: GeneratedImage = {
    id: String(state.nextGeneratedImageId++),
    prompt,
    fileId,
    url: `/api/files/${fileId}/content`,
    fileName,
    mime,
    model: model.displayName || model.modelId,
    modelId: model.id,
    type,
    sourceFileIds,
    sourcePaths: sourceFileIds.length ? sourceFileIds.join(",") : "",
    createdAt: Date.now(),
  };
  state.generatedImages.unshift(generated);
  state.generatedImages = state.generatedImages.slice(0, 300);
  saveState();
  return generated;
}

export async function callImageGeneration(input: {
  prompt: string;
  numberOfImages: number;
  aspectRatio: string;
  referenceFileIds?: number[];
  /** 4-4: explicit model override (for provider testing). Defaults to global setting; callers must not
   *  temporarily mutate global state — concurrent image requests would pick up the wrong model. */
  overrideModelUuid?: string;
  /** Domain 10-2: abort upstream request when frontend cancels/disconnects instead of idling until timeout. */
  signal?: AbortSignal;
}) {
  bumpAnalyticsImgCount();
  // Image gen is fail-fast (no fallback; tell user to configure). findModel falls back to
  // first provider + guessed gpt-image-2 for unknown ids, so intercept unconfigured state here.
  // Provider test path passes overrideModelUuid (validated at endpoint), so only guard global setting.
  if (!input.overrideModelUuid && !modelExists(state.settings.imageGenerationModelId)) {
    throw new Error("No image generation model configured. Please select one in Settings -> Models -> Scenario Models");
  }
  const picked = findModel(input.overrideModelUuid || state.settings.imageGenerationModelId);
  const providerItem = picked.provider;
  const modelItem = picked.model;
  // Subscription-provider aware: oauth path resolves via core (may refresh under lock), apiKey path returns providerHeaders()
  // unchanged. Calling providerHeaders directly would send an empty Bearer for oauth providers (§13.3).
  const resolvedAuth = await resolveProviderAuthForProvider(providerItem, { signal: input.signal });
  const selectedModel = modelItem.modelId === "auto" ? "gpt-image-2" : modelItem.modelId;
  const count = Math.min(4, Math.max(1, Number(input.numberOfImages) || 1));
  const sizes = imageSize(input.aspectRatio);
  const references = (input.referenceFileIds ?? [])
    .map((fileId) => state.files.find((file) => file.id === fileId))
    .filter(Boolean) as StoredFile[];
  const started = Date.now();

  if (providerItem.type === "google") {
    if (references.length > 0) throw new Error("Gemini image edit is not supported by the original provider implementation");
    const endpoint = `${providerItem.baseUrl.replace(/\/+$/, "")}/models/${selectedModel}:predict`;
    const body = applyModelCustomBody({
      instances: [{ prompt: input.prompt }],
      parameters: { sampleCount: count, aspectRatio: sizes.google },
    }, modelItem);
    const response = await fetchWithTimeout(endpoint, {
      method: "POST",
      headers: applyModelRequestHeaders({ "Content-Type": "application/json", ...resolvedAuth.headers }, providerItem, modelItem),
      body: JSON.stringify(body),
      timeoutMs: IMAGE_GEN_TIMEOUT_MS,
      signal: input.signal,
    });
    const text = await response.text();
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url: endpoint,
      ok: response.ok,
      status: response.status,
      kind: "provider:image:generation",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: applyModelRequestHeaders({ "Content-Type": "application/json" }, providerItem, modelItem),
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: jsonBody(body),
      responseBody: textBody(text),
      error: response.ok ? undefined : textBody(text),
    });
    if (!response.ok) throw new Error(`Failed to generate image: ${response.status} ${text.slice(0, 500)}`);
    const raw = JSON.parse(text || "{}");
    const predictions = Array.isArray(raw.predictions) ? raw.predictions : [];
    const items = [];
    for (const item of predictions) {
      const data = String(item?.bytesBase64Encoded ?? "");
      if (data) items.push(await saveGeneratedImage(data, "image/png", input.prompt, modelItem, "image_generation"));
    }
    return items;
  }

  if (providerItem.type !== "openai") {
    throw new Error("Image generation is supported for OpenAI-compatible and Google providers");
  }

  const base = resolvedAuth.baseUrl?.replace(/\/+$/, "") ?? providerItem.baseUrl.replace(/\/+$/, "");
  const headers = applyModelRequestHeaders({ ...resolvedAuth.headers }, providerItem, modelItem);
  if (references.length > 0) {
    // OpenRouter has no /images/edits: reference images go via /images/generations input_references
    // as data URLs; response is still data[], persisted and tracked identically to multipart edits.
    if (isOpenRouterImageHost(base)) {
      const endpoint = `${base}/images/generations`;
      const body = applyModelCustomBody(
        openRouterImageEditBody({
          modelId: selectedModel,
          prompt: input.prompt,
          count,
          size: sizes.openai,
          references: references.map((file) => ({ data: readFileSync(file.path), mime: file.mime || "image/png" })),
        }),
        modelItem,
      );
      const response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs: IMAGE_GEN_TIMEOUT_MS,
        signal: input.signal,
      });
      const text = await response.text();
      addLog({
        providerId: providerItem.id,
        providerName: providerItem.name,
        url: endpoint,
        ok: response.ok,
        status: response.status,
        kind: "provider:image:edit",
        durationMs: Date.now() - started,
        method: "POST",
        requestHeaders: headers,
        responseHeaders: Object.fromEntries(response.headers.entries()),
        requestBody: jsonBody(body),
        responseBody: textBody(text),
        error: response.ok ? undefined : textBody(text),
      });
      if (!response.ok) throw new Error(`Failed to edit image: ${response.status} ${text.slice(0, 500)}`);
      return await collectImageResponseItems(text, input.prompt, modelItem, "image_edit", references.map((file) => file.id));
    }

    const endpoint = `${base}/images/edits`;
    const form = new FormData();
    form.append("model", selectedModel);
    form.append("prompt", input.prompt);
    form.append("n", String(count));
    form.append("size", sizes.openai);
    const field = references.length === 1 ? "image" : "image[]";
    for (const reference of references) {
      form.append(field, new Blob([readFileSync(reference.path)], { type: reference.mime || "image/png" }), reference.fileName);
    }
    for (const entry of customBodyEntriesForForm(modelItem)) {
      form.append(entry.key, customFormValue(entry.value));
    }
    const response = await fetchWithTimeout(endpoint, { method: "POST", headers, body: form, timeoutMs: IMAGE_GEN_TIMEOUT_MS, signal: input.signal });
    const text = await response.text();
    addLog({
      providerId: providerItem.id,
      providerName: providerItem.name,
      url: endpoint,
      ok: response.ok,
      status: response.status,
      kind: "provider:image:edit",
      durationMs: Date.now() - started,
      method: "POST",
      requestHeaders: headers,
      responseHeaders: Object.fromEntries(response.headers.entries()),
      requestBody: `multipart image edit\nmodel=${selectedModel}\nn=${count}\nsize=${sizes.openai}\nreferences=${references.map((file) => file.fileName).join(", ")}\ncustom=${customBodyEntriesForForm(modelItem).map((entry) => entry.key).join(", ") || "-"}`,
      responseBody: textBody(text),
      error: response.ok ? undefined : textBody(text),
    });
    if (!response.ok) throw new Error(`Failed to edit image: ${response.status} ${text.slice(0, 500)}`);
    return await collectImageResponseItems(text, input.prompt, modelItem, "image_edit", references.map((file) => file.id));
  }

  const endpoint = `${base}/images/generations`;
  const body = applyModelCustomBody(
    isGrokImageHost(base, selectedModel)
      ? { model: selectedModel, prompt: input.prompt, n: count }
      : { model: selectedModel, prompt: input.prompt, n: count, size: sizes.openai },
    modelItem,
  );
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    timeoutMs: IMAGE_GEN_TIMEOUT_MS,
    signal: input.signal,
  });
  const text = await response.text();
  addLog({
    providerId: providerItem.id,
    providerName: providerItem.name,
    url: endpoint,
    ok: response.ok,
    status: response.status,
    kind: "provider:image:generation",
    durationMs: Date.now() - started,
    method: "POST",
    requestHeaders: headers,
    responseHeaders: Object.fromEntries(response.headers.entries()),
    requestBody: jsonBody(body),
    responseBody: textBody(text),
    error: response.ok ? undefined : textBody(text),
  });
  if (!response.ok) throw new Error(`Failed to generate image: ${response.status} ${text.slice(0, 500)}`);
  return await collectImageResponseItems(text, input.prompt, modelItem, "image_generation");
}

// Tail of OpenAI images response (parse each data[] item -> persist and register). Shared by generation and both edit paths.
async function collectImageResponseItems(
  text: string,
  prompt: string,
  modelItem: Model,
  type: GeneratedImage["type"],
  sourceFileIds: number[] = [],
) {
  const raw = JSON.parse(text || "{}");
  const defaultFormat = String(raw.output_format ?? "png");
  const items = [];
  for (const item of Array.isArray(raw.data) ? raw.data : []) {
    const parsed = await parseImageDataItem(item as Record<string, JsonValue> | undefined, defaultFormat);
    if (parsed) items.push(await saveGeneratedImage(parsed.data, parsed.mime, prompt, modelItem, type, sourceFileIds));
  }
  return items;
}
