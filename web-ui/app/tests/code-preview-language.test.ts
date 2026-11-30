import { describe, expect, test } from "bun:test";

import { getCodePreviewLanguage } from "~/components/workbench/code-preview-language";

describe("getCodePreviewLanguage", () => {
  test("maps html/htm to html and svg/md/mermaid to their own types", () => {
    expect(getCodePreviewLanguage("html")).toBe("html");
    expect(getCodePreviewLanguage("HTM")).toBe("html");
    expect(getCodePreviewLanguage("svg")).toBe("svg");
    expect(getCodePreviewLanguage("md")).toBe("markdown");
    expect(getCodePreviewLanguage("mmd")).toBe("mermaid");
  });
  test("xml is not previewable", () => {
    expect(getCodePreviewLanguage("xml")).toBeNull();
  });
  test("unknown language and empty string are not previewable", () => {
    expect(getCodePreviewLanguage("python")).toBeNull();
    expect(getCodePreviewLanguage("")).toBeNull();
  });
});
