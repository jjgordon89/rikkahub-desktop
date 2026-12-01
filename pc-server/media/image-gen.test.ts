// media/image-gen.test.ts — Image generation request body helper tests.

import { describe, expect, test } from "bun:test";
import { isGrokImageHost, isOpenRouterImageHost, openRouterImageEditBody, wantsImageSize } from "./image-gen";

describe("isGrokImageHost (exact host/subdomain match)", () => {
  test("matches x.ai and subdomains", () => {
    expect(isGrokImageHost("https://api.x.ai/v1", "gpt-image-2")).toBe(true);
    expect(isGrokImageHost("https://image.x.ai/v1", "gpt-image-2")).toBe(true);
  });

  test("does not false-match relay domains containing x.ai substring", () => {
    expect(isGrokImageHost("https://xxx-max.ai/v1", "gpt-image-2")).toBe(false);
    expect(isGrokImageHost("https://api.example.com/x.ai/v1", "gpt-image-2")).toBe(false);
  });

  test("matches any host when model name contains grok", () => {
    expect(isGrokImageHost("https://openrouter.ai/api/v1", "x-ai/grok-4-image")).toBe(true);
  });

  test("falls back to model name without throwing on invalid baseUrl", () => {
    expect(isGrokImageHost("not-a-url", "gpt-image-2")).toBe(false);
    expect(isGrokImageHost("not-a-url", "grok-image")).toBe(true);
  });
});

describe("wantsImageSize", () => {
  test("passes through explicit resolutions", () => {
    expect(wantsImageSize("1024x1024")).toBe(true);
    expect(wantsImageSize(" 1536x1024 ")).toBe(true);
  });

  test("omits auto and empty string", () => {
    expect(wantsImageSize("auto")).toBe(false);
    expect(wantsImageSize("AUTO")).toBe(false);
    expect(wantsImageSize("")).toBe(false);
    expect(wantsImageSize("  ")).toBe(false);
  });
});

describe("isOpenRouterImageHost", () => {
  test("matches openrouter.ai only, excluding subdomains and other hosts", () => {
    expect(isOpenRouterImageHost("https://openrouter.ai/api/v1")).toBe(true);
    expect(isOpenRouterImageHost("https://api.openai.com/v1")).toBe(false);
    expect(isOpenRouterImageHost("https://openrouter.ai.evil.com/v1")).toBe(false);
  });
});

describe("openRouterImageEditBody (input_references shape)", () => {
  const pngBytes = Buffer.from([1, 2, 3]);

  test("encodes reference image as data URL with expected fields", () => {
    const body = openRouterImageEditBody({
      modelId: "bytedance-seed/seedream-4.5",
      prompt: "make it watercolor",
      count: 1,
      size: "2048x2048",
      references: [{ data: pngBytes, mime: "image/png" }],
    });
    expect(body.model).toBe("bytedance-seed/seedream-4.5");
    expect(body.prompt).toBe("make it watercolor");
    expect(body.n).toBe(1);
    expect(body.size).toBe("2048x2048");
    expect(body.input_references).toEqual([
      { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
    ]);
  });

  test("omits size when set to auto", () => {
    const body = openRouterImageEditBody({
      modelId: "google/gemini-2.5-flash-image",
      prompt: "p",
      count: 2,
      size: "auto",
      references: [{ data: pngBytes, mime: "image/png" }],
    });
    expect(body.size).toBeUndefined();
    expect(body.n).toBe(2);
  });

  test("preserves reference image order and defaults missing mime to png", () => {
    const body = openRouterImageEditBody({
      modelId: "m",
      prompt: "p",
      count: 1,
      size: "1024x1024",
      references: [
        { data: pngBytes, mime: "image/jpeg" },
        { data: Buffer.from([9]), mime: "" },
      ],
    });
    expect(body.input_references).toEqual([
      { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } },
      { type: "image_url", image_url: { url: "data:image/png;base64,CQ==" } },
    ]);
  });
});
