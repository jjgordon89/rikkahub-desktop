// Batch 2 R5-6 regression: settings/keybindings action validation must only accept own keys of defaults.
// Old code used `body.action in defaults`, which walks the prototype chain: "__proto__" replaces
// current's prototype (silently dropping the write), and "constructor"/"toString" persist as junk keys
// in settings.keybindings. Tests rejection paths only; valid actions go through real updateSettings
// persistence, covered by app-layer and existing e2e tests.
import { describe, expect, test } from "bun:test";

import { handleSettingsRoutes } from "./handlers/settings";

async function postKeybinding(action: unknown): Promise<Response | null> {
  const url = new URL("http://127.0.0.1/api/settings/keybindings");
  const request = new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, keys: ["ctrl", "x"] }),
  });
  return handleSettingsRoutes(request, url, "settings/keybindings");
}

describe("settings/keybindings action allowlist (prototype chain guard)", () => {
  test.each(["__proto__", "constructor", "toString", "hasOwnProperty"])(
    "prototype key %s is rejected with 400",
    async (key) => {
      const res = await postKeybinding(key);
      expect(res?.status).toBe(400);
    },
  );

  test("non-string action is rejected with 400", async () => {
    const res = await postKeybinding(123);
    expect(res?.status).toBe(400);
  });

  test("unknown action outside defaults is rejected with 400", async () => {
    const res = await postKeybinding("definitely-not-a-real-action");
    expect(res?.status).toBe(400);
  });
});
