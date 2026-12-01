// model-providers/model-name-heuristic.ts — Heuristic model display-name formatting (render fallback)
//
// Layered contract: deterministic first impression (this pure local sync module) + silent
// authoritative correction (models.dev official names persisted by display-names.ts).
// Separated by isUnclaimedModelDisplayName (empty / equals id / typographically equivalent to id).
// Heuristics are NEVER persisted — only upstream API names, models.dev official names, or user
// custom names are persisted.
//
// Pipeline (calibrated against models.dev catalog; tests in model-name-heuristic.test.ts):
//   slash local segment -> vendor dot-prefix strip -> deployment suffix strip -> tokenize ->
//   token normalization (noise/brand/acronym/size casing) -> brand hyphen join -> version dot-merge -> hyphen pairs
//
// Rule: zero imports, pure string operations — imported directly by web-ui via `@server`.

/** Brand token -> official casing. Hyphenated values (e.g. "GPT-") join with a following
 *  digit-leading token (GPT-5.4/GPT-4o) and drop the hyphen before pure letters (gpt-oss). */
const BRAND_WORDS: Record<string, string> = {
  gpt: "GPT-",
  glm: "GLM-",
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  grok: "Grok",
  deepseek: "DeepSeek",
  kimi: "Kimi",
  qwen: "Qwen",
  qwq: "QwQ",
  qvq: "QVQ",
  minimax: "MiniMax",
  hunyuan: "Hunyuan",
  hy: "Hunyuan",
  doubao: "Doubao",
  step: "Step",
  mimo: "MiMo",
  longcat: "LongCat",
  muse: "Muse",
  llama: "Llama",
  veo: "Veo",
  mistral: "Mistral",
  mixtral: "Mixtral",
  command: "Command",
  sonar: "Sonar",
  perplexity: "Perplexity",
  ollama: "Ollama",
  viking: "Viking",
  ling: "Ling",
  nanook: "Nanook",
  inkling: "Inkling",
  seed: "Seed",
  nemotron: "Nemotron",
  hunyuanimage: "HunyuanImage",
  stable: "Stable",
};

/** Brand+X variants where trailing X is always uppercase (e.g. glm-5.3-flashx -> "FlashX").
 *  Full words ending in x (max/codex/flux/flex) are excluded. */
const X_SUFFIX_WORDS: Record<string, string> = {
  flashx: "FlashX",
  airx: "AirX",
  tensorx: "TensorX",
};

/** Families with a space between brand and digit (llama4 -> "Llama 4", veo3.1 -> "Veo 3.1");
 *  other families join directly (qwen3 -> "Qwen3.5", glm5 -> "GLM-5V", k2 -> "K2.7"). */
const SPACE_SEPARATED_BRAND_NUMBERS = new Set(["llama", "veo"]);

/** Always-uppercase acronyms (qwen3-vl -> "VL", gemma-*-it -> "IT", gpt-oss -> "OSS"). */
const ACRONYM_TOKENS: Record<string, string> = {
  vl: "VL",
  it: "IT",
  oss: "OSS",
  tts: "TTS",
  asr: "ASR",
  ernie: "ERNIE",
  flux: "FLUX",
};

/** Deployment/reseller noise tokens omitted from official names (ga, maas, c4ai, labs, zai). */
const NOISE_TOKENS = new Set(["ga", "maas", "zai", "c4ai", "labs"]);

/** Adjacent word pairs officially hyphenated (multi-agent, flash-lite); others use spaces. */
const JOINED_TOKEN_PAIRS: Record<string, string> = {
  "multi-agent": "Multi-Agent",
  "non-reasoning": "Non-Reasoning",
  "flash-lite": "Flash-Lite",
};

/** Exact full-id overrides for frequent IDs lacking family clues (e.g. k3 -> "Kimi K3",
 *  k3-256k -> "Kimi K3-256K", chatgpt-image). */
const EXACT_ID_OVERRIDES: Record<string, string> = {
  k3: "Kimi K3",
  "k3-256k": "Kimi K3-256K",
  "chatgpt-image-latest": "GPT-Image",
};

/** Bare k+<version> leading token used by Moonshot endpoints without a kimi- prefix. */
const KIMI_BARE_VERSION = /^k\d+(\.\d+)?$/i;

/** OpenAI o-series (o3-mini/o1-pro) is officially all-lowercase hyphenated; keep verbatim. */
const OPENAI_O_SERIES = /^o\d{1,2}([-_\s]|$)/;

/** Lowercase-after-brand words: OpenAI mini is lowercase (GPT-5.4 mini / GPT-4o mini),
 *  while other families capitalize Mini. */
const LOWERCASE_AFTER_BRAND_PREFIX = /^(GPT-|o\d)/;

/** Left token pattern for version dot-merging: 1-2 digits ("4") or letter-prefixed ("K2", "GLM-5", "Qwen3").
 *  1-2 digit cap avoids matching years like 2025-10. */
const DOT_MERGE_LEFT = /^(?:[A-Za-z]+-?)?\d{1,2}(\.\d+)?$/;

/** Right token pattern for version dot-merging: 1-2 digits ("0" allowed, 2-digit 0-padded months excluded). */
const DOT_MERGE_RIGHT = /^(0|[1-9]\d?)$/;

/** Strip Bedrock/Vertex region.vendor. prefixes (us.meta.llama4..., mistral.voxtral...),
 *  preserving product-internal dots (FLUX.1-dev) and keeping the vendor segment when the
 *  remainder starts with a single-letter version (deepseek.v3.2 -> "DeepSeek V3.2"). */
function stripVendorDotPrefixes(localPart: string): string {
  let s = localPart;
  for (;;) {
    const m = s.match(/^([a-z]+(?:-[a-z]+)*)\./);
    if (!m) break;
    const rest = s.slice(m[0].length);
    if (!/^[a-z]/.test(rest)) break;
    if (/^[a-z]\d+(\.\d+)?([-_]|$)/.test(rest)) return `${m[1]}-${rest}`;
    s = rest;
  }
  return s;
}

/** Strip deployment suffixes (@route, -latest unless bare brand remains, -YYYYMMDD,
 *  -YYYY-MM-DD, -YYMMDD, -MM-YYYY, Bedrock -v1:0). Bare -vN and 4-digit tags are kept. */
function stripDeploySuffixes(localPart: string): string {
  // Colon size tag (Ollama style llama3.3:70b): treat colon as hyphen before tokenizing;
  // Bedrock -v1:0 suffixes are stripped below.
  let s = localPart.replace(/:(\d+[a-z]+)$/i, "-$1");
  if (/-latest$/i.test(s)) {
    const base = s.slice(0, -"-latest".length);
    // Keep -latest if stripping leaves only a bare brand word (e.g. kimi-latest)
    if (/-|\d/.test(base)) s = base;
  }
  // Loop until fixed point: suffixes can stack (e.g. -20250929-v1:0).
  for (;;) {
    const next = s
      .replace(/@[\w.-]+$/, "")
      .replace(/-\d{8}$/, "")
      .replace(/-\d{4}-\d{2}-\d{2}$/, "")
      .replace(/-\d{6}$/, "")
      .replace(/-\d{2}-\d{4}$/, "")
      .replace(/-v?\d+:\d+$/i, "");
    if (next === s) return s;
    s = next;
  }
}

/** Normalize a single token. prev is the previous emitted word (for mini casing).
 *  Tokens already containing uppercase are returned as-is for idempotence. */
function prettifyToken(token: string, prev: string | undefined): string {
  const lower = token.toLowerCase();
  if (BRAND_WORDS[lower]) return BRAND_WORDS[lower];
  if (ACRONYM_TOKENS[lower]) return ACRONYM_TOKENS[lower];
  if (X_SUFFIX_WORDS[lower]) return X_SUFFIX_WORDS[lower]; // flashx/airx/tensorx → FlashX/AirX/TensorX
  const dotted = token.match(/^([a-z]+)\.(\d+(?:\.\d+)?)$/);
  if (dotted && ACRONYM_TOKENS[dotted[1]]) return `${ACRONYM_TOKENS[dotted[1]]}.${dotted[2]}`; // flux.1-dev after strip -> "flux.1" -> FLUX.1
  if (/^\d+(\.\d+)*$/.test(token)) return token; // 5 / 5.4 / 20251001 / 0711
  if (token !== lower) return token; // Already has uppercase: leave as-is
  if (token === "4o") return token; // GPT-4o keeps lowercase o; other digit+letter suffixes uppercase
  let m = token.match(/^(\d+)x(\d+)([a-z]*)$/);
  if (m) return `${m[1]}x${m[2]}${m[3].toUpperCase()}`; // 8x7b -> 8x7B (keep multiplier x lowercase)
  m = token.match(/^(\d+(?:\.\d+)?)([a-z]+)$/);
  if (m) return `${m[1]}${m[2].toUpperCase()}`; // 17b/256k/5v/128e → 17B/256K/5V/128E
  m = token.match(/^([a-z]+)(\d+(?:\.\d+)?)([a-z]*)$/);
  if (m) {
    const brand = BRAND_WORDS[m[1]] ?? (m[1][0].toUpperCase() + m[1].slice(1));
    const sep = SPACE_SEPARATED_BRAND_NUMBERS.has(m[1]) ? " " : "";
    return `${brand}${sep}${m[2]}${m[3].toUpperCase()}`; // k2/a3b/r7b/hy4 → K2/A3B/R7B/Hy4;llama4/veo3.1 → Llama 4/Veo 3.1
  }
  if (token === "mini" && prev !== undefined && LOWERCASE_AFTER_BRAND_PREFIX.test(prev)) {
    return "mini";
  }
  if (/^[a-z]/.test(token)) return token.slice(0, 1).toUpperCase() + token.slice(1);
  return token;
}

/** Typographic equivalence check: compares after ignoring case and separators (-/./ /_//).
 *  Equivalent official names add no information beyond id and are not persisted. */
export function isTypographicVariant(a: string, b: string): boolean {
  const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  return fold(a) === fold(b);
}

/** Unclaimed signal: displayName is empty, equals modelId, or is typographically equivalent.
 *  Shared by display.ts (render) and display-names.ts (persist) so both agree on ownership. */
export function isUnclaimedModelDisplayName(
  displayName: string | null | undefined,
  modelId: string | null | undefined,
): boolean {
  const display = String(displayName ?? "").trim();
  if (!display) return true; // Degraded data: treat as unclaimed
  return isTypographicVariant(display, String(modelId ?? "").trim());
}


/** Format model ID into a clean display name. Pure and idempotent; returns empty string for empty input. */
export function prettifyModelId(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) return trimmed;
  if (EXACT_ID_OVERRIDES[trimmed]) return EXACT_ID_OVERRIDES[trimmed];
  if (OPENAI_O_SERIES.test(trimmed)) return trimmed;

  // Relay prefix (vendor/model or org/model): drop prefix and format only the local segment.
  const localPart = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  const cleaned = stripDeploySuffixes(stripVendorDotPrefixes(localPart));
  // Word boundaries: hyphen/underscore/space. Dots are NOT boundaries (version numbers like 5.4).
  const tokens = cleaned.split(/[-_\s]+/).filter(Boolean);

  const words: string[] = [];
  // Join hyphenated brands (GPT-/GLM-) with following digit-leading token, or drop trailing hyphen before letters.
  let danglingBrandTail = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    if (NOISE_TOKENS.has(lower)) continue;
    // Drop mid-id 0\d{3} deployment dates (e.g. grok-4.20-0309-reasoning); keep trailing ones.
    if (i < tokens.length - 1 && /^0\d{3}$/.test(token)) continue;
    // doubao-seed is a compound brand ("Doubao Seed 2.0 Pro"); avoid duplicating "Seed".
    if (lower === "seed" && words.length > 0 && words[words.length - 1] === "Doubao") {
      words[words.length - 1] = "Doubao Seed";
      continue;
    }
    let word = prettifyToken(token, words[words.length - 1]);
    if (words.length === 0 && KIMI_BARE_VERSION.test(token)) word = `Kimi ${word}`;
    // Spaced-version families (llama/veo) keep a space before digit versions ("Llama 4 Scout").
    if (word === "Llama" && /^\d/.test(tokens[i + 1] ?? "")) {
      words.push(word);
      danglingBrandTail = false;
      continue;
    }
    if (danglingBrandTail) {
      if (/^\d/.test(token)) {
        words[words.length - 1] += word;
        danglingBrandTail = false;
        continue;
      }
      words[words.length - 1] = words[words.length - 1].replace(/-$/, "");
      danglingBrandTail = false;
    }
    // Split multi-word outputs (llama3 -> "Llama 3") so subsequent version dot-merging matches.
    for (const piece of word.split(" ")) words.push(piece);
    danglingBrandTail = word.endsWith("-");
  }
  if (danglingBrandTail && words.length) {
    words[words.length - 1] = words[words.length - 1].replace(/-$/, "");
  }

  // Dot-merge version pairs (claude-opus-4-6 -> 4.6, kimi-k2-7 -> K2.7, seed-2-0 -> 2.0).
  // Scan right-to-left and skip if left already contains a dot (prevents 1-2-3 -> 1.2.3).
  for (let i = words.length - 1; i > 0; i--) {
    if (!DOT_MERGE_RIGHT.test(words[i])) continue;
    const left = words[i - 1];
    if (!DOT_MERGE_LEFT.test(left) || left.includes(".")) continue;
    words.splice(i - 1, 2, `${left}.${words[i]}`);
  }

  for (let i = words.length - 1; i > 0; i--) {
    const joined = JOINED_TOKEN_PAIRS[`${words[i - 1]}-${words[i]}`.toLowerCase()];
    if (joined) words.splice(i - 1, 2, joined);
  }

  // Re-hyphenate bare "<Brand>-Latest" (e.g. kimi-latest -> "Kimi-Latest") for 2-word names.
  if (words.length === 2 && words[1] === "Latest") {
    words.splice(0, 2, `${words[0]}-Latest`);
  }

  return words.join(" ").replace(/\s+/g, " ").trim();
}
