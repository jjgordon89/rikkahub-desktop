// speech-catalog.test.ts — Parity contract between frontend speech catalog and backend defaults.
// Ensures supported types and default templates match media/tts.ts and media/asr.ts field-for-field.
import { describe, expect, test } from "bun:test";

import { TTS_PROVIDER_TYPES } from "@server/media/tts-providers/registry";
import { defaultTtsProvider } from "@server/media/tts";
import { defaultAsrProvider } from "@server/media/asr";
import { PC_KNOWN_ASR_TYPES } from "@server/foundation/types";
import {
  ASR_TYPES,
  asrFields,
  createAsrProvider,
  createTtsProvider,
  hasCustomizedAdvanced,
  TTS_TYPES,
  ttsFields,
  ttsSpec,
} from "~/components/settings/speech-catalog";

const withoutId = (value: Record<string, unknown>) => {
  const { id: _id, ...rest } = value;
  return rest;
};

describe("provider type sets", () => {
  test("TTS catalog matches backend implemented types", () => {
    expect([...TTS_TYPES].sort()).toEqual([...TTS_PROVIDER_TYPES].sort());
  });
  test("ASR catalog matches supported types", () => {
    expect([...ASR_TYPES].sort()).toEqual([...PC_KNOWN_ASR_TYPES].sort());
  });
});

describe("default templates match backend fallbacks", () => {
  test.each(TTS_TYPES.map((type) => [type]))("TTS %s", (type) => {
    expect(withoutId(createTtsProvider(type))).toEqual(withoutId(defaultTtsProvider(type) as never));
  });
  test("system speech fixed id matches backend", () => {
    expect(createTtsProvider("system").id).toBe(defaultTtsProvider("system").id);
  });
  test.each(ASR_TYPES.map((type) => [type]))("ASR %s", (type) => {
    expect(withoutId(createAsrProvider(type))).toEqual(withoutId(defaultAsrProvider(type as never) as never));
  });
});

describe("field declarations", () => {
  test("no duplicate field keys within a provider type", () => {
    for (const type of TTS_TYPES) {
      const keys = ttsFields(type).map((field) => field.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
    for (const type of ASR_TYPES) {
      const keys = asrFields(type).map((field) => field.key);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });
  test("unimplemented Android-only types still expose common connection fields", () => {
    expect(ttsFields("acme_future").length).toBeGreaterThan(0);
    expect(asrFields("mimo").length).toBeGreaterThan(0);
  });
  test("advanced attention dot is off for defaults and on when modified", () => {
    const draft = createTtsProvider("fish-audio") as Record<string, unknown>;
    const template = ttsSpec("fish-audio")!.template() as Record<string, unknown>;
    const fields = ttsFields("fish-audio");
    expect(hasCustomizedAdvanced(draft, fields, template)).toBe(false);
    expect(hasCustomizedAdvanced({ ...draft, temperature: 0.9 }, fields, template)).toBe(true);
  });
});
