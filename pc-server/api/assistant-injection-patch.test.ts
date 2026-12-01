// A1 regression: settings/assistant/injections partial-update patch (omitted = unchanged, explicit [] = clear).
import { describe, expect, test } from "bun:test";

import { buildAssistantInjectionPatch } from "./handlers/settings";

const settings = {
  modeInjections: [{ id: "m1" }, { id: "m2" }],
  lorebooks: [{ id: "l1" }],
  quickMessages: [{ id: "q1" }],
};

describe("buildAssistantInjectionPatch", () => {
  test("only overrides submitted arrays: omitted fields are absent from patch", () => {
    expect(buildAssistantInjectionPatch(settings, { quickMessageIds: ["q1"] })).toEqual({
      quickMessageIds: ["q1"],
    });
    expect(buildAssistantInjectionPatch(settings, {})).toEqual({});
  });

  test("explicit empty array clears field (distinct from omission)", () => {
    expect(buildAssistantInjectionPatch(settings, { modeInjectionIds: [] })).toEqual({
      modeInjectionIds: [],
    });
  });

  test("submitting all three arrays overrides all (legacy caller compat)", () => {
    expect(
      buildAssistantInjectionPatch(settings, {
        modeInjectionIds: ["m1"],
        lorebookIds: ["l1"],
        quickMessageIds: [],
      }),
    ).toEqual({ modeInjectionIds: ["m1"], lorebookIds: ["l1"], quickMessageIds: [] });
  });

  test("rejects unknown ids and only validates submitted fields", () => {
    expect(() => buildAssistantInjectionPatch(settings, { lorebookIds: ["ghost"] })).toThrow(
      "lorebookIds",
    );
    expect(buildAssistantInjectionPatch({ modeInjections: [] }, { lorebookIds: undefined })).toEqual(
      {},
    );
  });
});
