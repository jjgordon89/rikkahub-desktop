// settings-dialog-store.test.ts — Settings modal open/close, sub-tab memory, and deep-link params.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  closeSettingsDialog,
  currentSettingsSub,
  getSettingsParam,
  openSettingsDialog,
  rememberSettingsLocation,
  setSettingsDialogSection,
  setSettingsDialogSub,
  toggleSettingsDialog,
  useSettingsDialogStore,
  withSettingsLocation,
} from "~/stores/settings-dialog-store";

const originalWindow = (globalThis as { window?: unknown }).window;

function setAddressBarSearch(search: string) {
  (globalThis as { window?: unknown }).window = { location: { search } };
}

const currentSub = () => currentSettingsSub(useSettingsDialogStore.getState());

beforeEach(() => {
  useSettingsDialogStore.setState({ open: false, section: "general", subBySection: {}, search: "" });
  setAddressBarSearch("");
});

afterEach(() => {
  (globalThis as { window?: unknown }).window = originalWindow;
});

describe("openSettingsDialog", () => {
  test("navigates to section and sub when deep link includes sub", () => {
    openSettingsDialog("?section=models&sub=providers&providerId=p1");
    const state = useSettingsDialogStore.getState();
    expect(state.open).toBe(true);
    expect(state.section).toBe("models");
    expect(currentSub()).toBe("providers");
    expect(state.search).toBe("?section=models&sub=providers&providerId=p1");
  });

  test("uses remembered sub when deep link omits sub", () => {
    setSettingsDialogSection("network");
    setSettingsDialogSub("port");
    setSettingsDialogSection("general");
    openSettingsDialog("?section=network");
    expect(currentSub()).toBe("port");
  });

  test("maps legacy section id deep link to new location", () => {
    openSettingsDialog("?section=proxy");
    expect(useSettingsDialogStore.getState().section).toBe("network");
    expect(currentSub()).toBe("proxy");
  });

  test("opening without args restores last section/sub and clears stale deep-link params", () => {
    openSettingsDialog("?section=models&sub=providers&providerId=p1");
    setSettingsDialogSection("speech");
    setSettingsDialogSub("asr");
    closeSettingsDialog();
    openSettingsDialog();
    const state = useSettingsDialogStore.getState();
    expect(state.section).toBe("speech");
    expect(currentSub()).toBe("asr");
    expect(state.search).toBe("");
  });

  test("invalid section does not corrupt current location", () => {
    setSettingsDialogSection("data");
    openSettingsDialog("?section=not-a-section");
    expect(useSettingsDialogStore.getState().section).toBe("data");
    expect(currentSub()).toBe("backup");
  });

  test("toggle opens and closes", () => {
    toggleSettingsDialog();
    expect(useSettingsDialogStore.getState().open).toBe(true);
    toggleSettingsDialog();
    expect(useSettingsDialogStore.getState().open).toBe(false);
  });
});

describe("sub-section memory", () => {
  test("restores previous sub when switching away and back", () => {
    setSettingsDialogSection("extensions");
    setSettingsDialogSub("quick");
    setSettingsDialogSection("memory");
    expect(currentSub()).toBeNull();
    setSettingsDialogSection("extensions");
    expect(currentSub()).toBe("quick");
  });

  test("defaults to first sub for unvisited section", () => {
    setSettingsDialogSection("stats");
    expect(currentSub()).toBe("usage");
  });

  test("ignores sub that does not belong to current section", () => {
    setSettingsDialogSection("general");
    setSettingsDialogSub("tts");
    expect(currentSub()).toBe("profile");
  });

  test("full-page write shares memory with modal and returns resolved sub", () => {
    expect(rememberSettingsLocation({ section: "speech", sub: "asr" })).toBe("asr");
    expect(rememberSettingsLocation({ section: "data", sub: null })).toBe("backup");
    setSettingsDialogSection("speech");
    expect(currentSub()).toBe("asr");
  });
});

describe("getSettingsParam", () => {
  test("reads modal deep-link params when modal is open, ignoring URL", () => {
    setAddressBarSearch("?providerId=from-address-bar");
    openSettingsDialog("?section=models&sub=providers&providerId=from-dialog");
    expect(getSettingsParam("providerId")).toBe("from-dialog");
  });

  test("reads URL search params when modal is closed", () => {
    setAddressBarSearch("?section=extensions&sub=injection&tab=lorebook");
    expect(getSettingsParam("tab")).toBe("lorebook");
  });

  test("deep link is one-shot: cleared after manual section/sub switch", () => {
    openSettingsDialog("?section=models&sub=providers&providerId=p1");
    setSettingsDialogSub("scenes");
    expect(getSettingsParam("providerId")).toBeNull();

    openSettingsDialog("?section=models&sub=providers&providerId=p1");
    setSettingsDialogSection("network");
    expect(getSettingsParam("providerId")).toBeNull();
  });
});

describe("withSettingsLocation", () => {
  test("rewrites section/sub while preserving other query params", () => {
    const params = new URLSearchParams(
      withSettingsLocation("?section=general&sub=app&providerId=p1", "models", "providers"),
    );
    expect(params.get("section")).toBe("models");
    expect(params.get("sub")).toBe("providers");
    expect(params.get("providerId")).toBe("p1");
  });

  test("removes sub when section has no sub-sections", () => {
    const params = new URLSearchParams(withSettingsLocation("?section=general&sub=app", "memory", null));
    expect(params.get("section")).toBe("memory");
    expect(params.has("sub")).toBe(false);
  });

  test("empty query string produces location only", () => {
    expect(withSettingsLocation("", "about", null)).toBe("?section=about");
    expect(withSettingsLocation("", "data", "server")).toBe("?section=data&sub=server");
  });
});
