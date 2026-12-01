// assets/icons.ts — AI brand icon service (lobehub proxy + local cache + fallback SVG)
// Discipline: moved from server.ts; behavior unchanged.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { executableDir, rootDir } from "../foundation/paths";
import { mime } from "../api/request";

function fallbackSvg(name: string) {
  const first = (name.trim()[0] ?? "A")
    .toUpperCase()
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")
    .replace("'", "&apos;");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="32" fill="#E9EAEE"/><text x="32" y="38" font-family="system-ui, sans-serif" font-size="24" font-weight="600" text-anchor="middle" fill="#4E5969">${first}</text></svg>`;
}

const iconRules: Array<[RegExp, string]> = [
  [/rikka|auto/i, "rikkahub.svg"],
  [/(gpt|openai|o\d)/i, "openai.svg"],
  [/(gemini|nano-banana)/i, "gemini-color.svg"],
  [/google/i, "google-color.svg"],
  [/claude/i, "claude-color.svg"],
  [/anthropic/i, "anthropic.svg"],
  [/deepseek/i, "deepseek-color.svg"],
  // muse-spark/glimmer (Meta family) maps to Meta icon.
  [/meta\b|(?<!o)llama|muse/i, "meta-color.svg"],
  [/grok/i, "grok.svg"],
  [/qwen|qwq|qvq/i, "qwen-color.svg"],
  // Doubao: match Doubao icon before falling through to ByteDance.
  [/doubao|豆包/i, "doubao-color.svg"],
  [/openrouter/i, "openrouter.svg"],
  [/zhipu|智谱|glm/i, "zhipu-color.svg"],
  [/mistral/i, "mistral-color.svg"],
  // Tencent Hunyuan: also match bare hy3/hy4 model IDs with word boundaries.
  [/hunyuan|tencent|腾讯混元|\bhy[3-9]\b/i, "hunyuan-color.svg"],
  [/gemma/i, "gemma-color.svg"],
  [/perplexity/i, "perplexity-color.svg"],
  [/aliyun|阿里云|百炼/i, "alibabacloud-color.svg"],
  [/bytedance|火山/i, "bytedance-color.svg"],
  [/silicon|硅基/i, "siliconflow.svg"],
  [/aihubmix/i, "aihubmix-color.svg"],
  [/ollama/i, "ollama.svg"],
  // Explicitly match Copilot preset display name.
  [/github|copilot/i, "github.svg"],
  [/cloudflare/i, "cloudflare-color.svg"],
  [/minimax/i, "minimax-color.svg"],
  [/xai/i, "xai.svg"],
  [/juhenext/i, "juhenext.png"],
  // Bare K3+ short model IDs (word-bounded so grok-3 etc. do not match; k2 excluded to avoid LLM360 K2).
  [/kimi|\bk[3-9](?:\.\d+)?\b/i, "kimi-color.svg"],
  [/moonshot|月之暗面/i, "moonshot.svg"],
  [/302/i, "302ai.svg"],
  [/step|阶跃/i, "stepfun-color.svg"],
  [/intern|书生/i, "internlm-color.svg"],
  [/cohere|command-.+/i, "cohere-color.svg"],
  [/tavern/i, "tavern.png"],
  [/cerebras/i, "cerebras-color.svg"],
  [/nvidia/i, "nvidia-color.svg"],
  [/ppio|派欧/i, "ppio-color.svg"],
  [/vercel/i, "vercel.svg"],
  [/groq/i, "groq.svg"],
  [/tokenpony|小马算力/i, "tokenpony.svg"],
  [/ling|ring|百灵/i, "ling.png"],
  [/mimo|xiaomi|小米/i, "xiaomimimo.svg"],
  [/longcat/i, "longcat-color.svg"],
  [/linkup/i, "linkup.png"],
  [/bing/i, "bing.png"],
  [/tavily/i, "tavily.png"],
  [/exa/i, "exa.png"],
  [/brave/i, "brave.svg"],
  [/metaso|秘塔/i, "metaso.svg"],
  [/firecrawl/i, "firecrawl.svg"],
  [/jina/i, "jina.svg"],
  [/tinyfish/i, "tinyfish.svg"],
  // Use official Serper brand icon (not in lobehub icon set).
  [/serper/i, "serper.png"],
  [/searxng/i, "searxng.svg"],
  [/naapi|钠/i, "naapi.jpg"],
];

export function iconForName(name: string) {
  return iconRules.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

export async function serveAIIcon(name: string) {
  const iconName = iconForName(name);
  if (iconName) {
    const candidates = [
      resolve(executableDir, "icons", iconName),
      resolve(rootDir, "icons", iconName),
    ];
    const target = candidates.find((candidate) => existsSync(candidate));
    if (target) {
      return new Response(Bun.file(target), {
        headers: { "Content-Type": mime(target), "Cache-Control": "public, max-age=86400" },
      });
    }
  }
  return new Response(fallbackSvg(name), {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600" },
  });
}
