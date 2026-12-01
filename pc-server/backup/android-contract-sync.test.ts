// Topic 3 Batch 4: mechanical PC<->APP contract verification.
// Every PC discriminator must be classified as either Android-known (vendored set in
// foundation/types/android-contract.ts) or PC-only (export denylist), with zero overlap.
// When the Android reference repo is present locally, also verifies the vendored set
// against @SerialName annotations in Kotlin source.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { PC_MESSAGE_ANNOTATION_TYPES } from "../foundation/types/dto";
import { PC_MESSAGE_PART_TYPES } from "../foundation/types/parts";
import { PC_KNOWN_ASR_TYPES } from "../foundation/types";
import {
  ANDROID_ANNOTATION_TYPES,
  ANDROID_ASR_PROVIDER_TYPES,
  ANDROID_MESSAGE_PART_TYPES,
  ANDROID_SEARCH_SERVICE_TYPES,
  ANDROID_TTS_PROVIDER_TYPES,
} from "../foundation/types/android-contract";
import { TTS_PROVIDER_TYPES } from "../media/tts-providers/registry";
import {
  PC_ONLY_ANNOTATION_TYPES,
  PC_ONLY_MESSAGE_PART_TYPES,
  PC_ONLY_SEARCH_SERVICE_TYPES,
} from "./export";

const repoRoot = join(import.meta.dir, "..", "..");

/** Enforce strict binary classification: every PC discriminator is either Android-known or
 *  in the PC-only denylist, and the two sets must be disjoint. */
function classify(label: string, pcTypes: readonly string[], androidKnown: ReadonlySet<string>, pcOnly: ReadonlySet<string>) {
  for (const type of pcTypes) {
    expect(
      androidKnown.has(type) || pcOnly.has(type),
      `${label} "${type}" is unclassified: either add it to the vendored Android set in foundation/types/android-contract.ts or register it in the PC-only export denylist.`,
    ).toBe(true);
  }
  for (const type of pcOnly) {
    expect(
      androidKnown.has(type),
      `${label} denylist contains "${type}", which is an Android-known type — filtering it silently drops user data.`,
    ).toBe(false);
  }
}

describe("PC discriminators -> Android compatibility classification", () => {
  test("message annotations: all classified and disjoint from denylist", () => {
    classify("annotation", PC_MESSAGE_ANNOTATION_TYPES, ANDROID_ANNOTATION_TYPES, PC_ONLY_ANNOTATION_TYPES);
  });

  test("message parts: all classified and disjoint from denylist", () => {
    classify("part", PC_MESSAGE_PART_TYPES, ANDROID_MESSAGE_PART_TYPES, PC_ONLY_MESSAGE_PART_TYPES);
  });

  test("search services: all web-ui creatable types classified and disjoint from denylist", () => {
    // Extract creatable search service types directly from web-ui search.tsx.
    const source = readFileSync(join(repoRoot, "web-ui", "app", "components", "settings", "search.tsx"), "utf8");
    const arrayMatch = source.match(/\[\s*((?:"[a-z0-9_]+"\s*,\s*)+"[a-z0-9_]+"\s*,?\s*)\]\s*as const/);
    expect(arrayMatch, "Service types `as const` array not found in web-ui search.tsx; update extraction logic if refactored").toBeTruthy();
    const creatable = [...arrayMatch![1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect(creatable.length).toBeGreaterThanOrEqual(10);
    classify("search service", creatable, ANDROID_SEARCH_SERVICE_TYPES, PC_ONLY_SEARCH_SERVICE_TYPES);
  });

  // C2: TTS and ASR provider types must all be Android-known (PC subset of APP).
  test("TTS providers: all registry types are Android-known", () => {
    classify("TTS provider", TTS_PROVIDER_TYPES, ANDROID_TTS_PROVIDER_TYPES, new Set());
  });

  test("ASR providers: all PC types are Android-known (PC subset of APP)", () => {
    classify("ASR provider", PC_KNOWN_ASR_TYPES, ANDROID_ASR_PROVIDER_TYPES, new Set());
  });
});

// ── When Android reference repo is present: verify vendored sets against Kotlin source ──
const androidRoot = join(repoRoot, "Reference-project", "Rikkahub-Android");
const androidKt = {
  search: join(androidRoot, "search", "src", "main", "java", "me", "rerere", "search", "SearchService.kt"),
  messagePart: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "ui", "UIMessagePart.kt"),
  messageAnnotation: join(androidRoot, "ai", "src", "main", "java", "me", "rerere", "ai", "ui", "UIMessageAnnotation.kt"),
  tts: join(androidRoot, "speech", "src", "main", "java", "me", "rerere", "tts", "provider", "TTSProviderSetting.kt"),
  asr: join(androidRoot, "speech", "src", "main", "java", "me", "rerere", "asr", "ASRProviderSetting.kt"),
} as const;
const androidRepoPresent = Object.values(androidKt).every((p) => existsSync(p));

if (!androidRepoPresent) {
  // Warn visibly when the Android reference repo is absent instead of skipping silently.
  console.warn(
    "\n[android-contract-sync] Android reference repo absent; skipping vendored<->Kotlin drift check " +
    `(expected path: ${androidRoot}). Vendored sets for parts/annotations/search/TTS/ASR were not compared against Kotlin source. ` +
    "Keep Reference-project/Rikkahub-Android for local dev; safe to ignore in CI.\n",
  );
}

function serialNamesIn(text: string): string[] {
  return [...text.matchAll(/@SerialName\("([^"]+)"\)/g)].map((m) => m[1]);
}

/** Extract the section from `sealed class X` to the next peer sealed/enum class or EOF
 *  so unrelated @SerialName enums in the same file aren't mixed in. */
function sealedBodyOf(text: string, sealedDecl: string): string {
  const start = text.indexOf(sealedDecl);
  if (start < 0) throw new Error(`Kotlin source changed: declaration not found: ${sealedDecl}`);
  const rest = text.slice(start + sealedDecl.length);
  const next = rest.search(/\n\s*(?:@\w+(?:\([^)]*\))?\s*\n\s*)*(?:sealed|enum)\s+class\s/);
  return next < 0 ? rest : rest.slice(0, next);
}

describe.skipIf(!androidRepoPresent)("vendored sets match Android Kotlin source", () => {
  test("SearchServiceOptions discriminators", () => {
    const fromSource = serialNamesIn(sealedBodyOf(readFileSync(androidKt.search, "utf8"), "sealed class SearchServiceOptions"));
    expect(fromSource.length).toBeGreaterThanOrEqual(15);
    expect(new Set(fromSource)).toEqual(new Set(ANDROID_SEARCH_SERVICE_TYPES));
  });

  test("UIMessagePart discriminators (including server_tool)", () => {
    const partNames = serialNamesIn(sealedBodyOf(readFileSync(androidKt.messagePart, "utf8"), "sealed class UIMessagePart"));
    expect(partNames.length).toBeGreaterThanOrEqual(8);
    expect(new Set(partNames)).toEqual(new Set(ANDROID_MESSAGE_PART_TYPES));
  });

  test("UIMessageAnnotation discriminators", () => {
    const annotationNames = serialNamesIn(sealedBodyOf(readFileSync(androidKt.messageAnnotation, "utf8"), "sealed class UIMessageAnnotation"));
    expect(new Set(annotationNames)).toEqual(new Set(ANDROID_ANNOTATION_TYPES));
  });

  test("TTSProviderSetting discriminators (C2)", () => {
    const fromSource = serialNamesIn(sealedBodyOf(readFileSync(androidKt.tts, "utf8"), "sealed class TTSProviderSetting"));
    expect(fromSource.length).toBeGreaterThanOrEqual(12);
    expect(new Set(fromSource)).toEqual(new Set(ANDROID_TTS_PROVIDER_TYPES));
  });

  test("ASRProviderSetting discriminators (C2)", () => {
    const fromSource = serialNamesIn(sealedBodyOf(readFileSync(androidKt.asr, "utf8"), "sealed class ASRProviderSetting"));
    expect(fromSource.length).toBeGreaterThanOrEqual(5);
    expect(new Set(fromSource)).toEqual(new Set(ANDROID_ASR_PROVIDER_TYPES));
  });
});
