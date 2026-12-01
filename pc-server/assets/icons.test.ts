// Model icon rule regressions (first-match-wins with word-boundary guards).
import { describe, expect, test } from "bun:test";

import { iconForName } from "./icons";

describe("iconForName", () => {
  test("Kimi family: official ids and bare K-series short names match", () => {
    expect(iconForName("kimi-k3")).toBe("kimi-color.svg");
    expect(iconForName("kimi-k2.7-code")).toBe("kimi-color.svg");
    expect(iconForName("kimi-latest")).toBe("kimi-color.svg");
    // Bare short names: word-boundary match
    expect(iconForName("k3")).toBe("kimi-color.svg");
    expect(iconForName("K3")).toBe("kimi-color.svg");
    expect(iconForName("k3.5")).toBe("kimi-color.svg");
    expect(iconForName("k4-preview")).toBe("kimi-color.svg");
  });

  test("no false positives when letter precedes k", () => {
    expect(iconForName("grok-3")).toBe("grok.svg");
    expect(iconForName("grok3")).toBe("grok.svg");
    expect(iconForName("deepseek3")).toBe("deepseek-color.svg");
    expect(iconForName("deepseek-v3")).toBe("deepseek-color.svg");
  });

  test("moonshot matches Moonshot provider icon", () => {
    expect(iconForName("moonshot-v1-8k")).toBe("moonshot.svg");
    expect(iconForName("月之暗面")).toBe("moonshot.svg");
  });

  test("search service types: serper/doubao/ollama/exa icon matches", () => {
    // serper uses official brand icon serper.png
    expect(iconForName("Serper")).toBe("serper.png");
    // Chinese label for Doubao must match doubao-color.svg rather than bytedance/fallback
    expect(iconForName("豆包")).toBe("doubao-color.svg");
    expect(iconForName("doubao")).toBe("doubao-color.svg");
    expect(iconForName("Ollama")).toBe("ollama.svg");
    expect(iconForName("Exa")).toBe("exa.png");
  });

  test("preset provider types: MiniMax/MIMO icon matches", () => {
    // Matches Android AIIconMatcher: MiniMax->minimax-color.svg, MIMO->xiaomimimo.svg
    expect(iconForName("MiniMax")).toBe("minimax-color.svg");
    expect(iconForName("MIMO")).toBe("xiaomimimo.svg");
  });

  test("renamed preset display names still match icons: Zhipu/Copilot/Vercel", () => {
    expect(iconForName("智谱")).toBe("zhipu-color.svg");
    // Shortened display name 'Copilot' lacks 'github'; rule must match explicitly.
    expect(iconForName("Copilot")).toBe("github.svg");
    expect(iconForName("GitHub Copilot")).toBe("github.svg");
    expect(iconForName("Vercel")).toBe("vercel.svg");
  });

  test("Tencent Hunyuan hy3/hy4: bare lowercase ids match with word boundaries", () => {
    expect(iconForName("hy3")).toBe("hunyuan-color.svg");
    expect(iconForName("hy4-preview")).toBe("hunyuan-color.svg");
    expect(iconForName("hunyuan-t1")).toBe("hunyuan-color.svg");
    // False-positive guards: hy substring without word boundary.
    expect(iconForName("shy")).not.toBe("hunyuan-color.svg");
  });

  test("Meta muse-spark/glimmer match meta icon (aligned with Android PATTERN_META)", () => {
    expect(iconForName("muse-spark")).toBe("meta-color.svg");
    expect(iconForName("muse-glimmer")).toBe("meta-color.svg");
    expect(iconForName("meta-llama-3")).toBe("meta-color.svg");
  });
});
