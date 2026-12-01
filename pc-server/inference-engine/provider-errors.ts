// inference-engine/provider-errors.ts — User-friendly mapping for provider errors
// (context overflow + rate limit/overload; renamed from context-overflow.ts as scope expanded)
//
// Providers format errors inconsistently; this module classifies and rewrites them into clear
// messages without altering error handling flow. Patterns are intentionally conservative:
// false positives are worse than false negatives. Chained in orchestrator as:
// proxy ?? contextOverflow ?? outputCap ?? rateLimit ?? raw.

export const CONTEXT_OVERFLOW_MESSAGE = "Context window exceeded. Consider compressing the conversation or switching to a model with a larger context window.";

const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
  // Official OpenAI error code; most OpenAI-compatible gateways forward it verbatim
  /context_length_exceeded/i,
  // OpenAI/DeepSeek phrasing: "This model's maximum context length is 65536 tokens. However..."
  /maximum context length/i,
  // Claude:"prompt is too long: 210145 tokens > 200000 maximum"
  /prompt is too long/i,
  // Claude (with max_tokens): "input length and `max_tokens` exceed context limit"
  /exceed[s]? context limit/i,
  // Gemini:"The input token count (1189529) exceeds the maximum number of tokens allowed (1048576)"
  /input token count .*exceeds/i,
  /exceeds the maximum number of tokens/i,
  // Generic fallback for other OpenAI-compatible providers
  /exceed[s]? (the )?context window/i,
];

/** Returns user-friendly message on context overflow errors, or null to keep original. */
export function classifyContextOverflowError(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (!text) return null;
  return CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(text)) ? CONTEXT_OVERFLOW_MESSAGE : null;
}

export const RATE_LIMIT_MESSAGE = "Provider rate-limited or temporarily overloaded (too many requests / insufficient quota / upstream busy). Please retry later or switch model/provider.";

const RATE_LIMIT_PATTERNS: RegExp[] = [
  // tool-loop throws `<name> <status>: <body>`; HTTP 429 is the authoritative rate-limit signal
  /\s429:/,
  // OpenAI "Rate limit reached" / code rate_limit_exceeded;Claude type rate_limit_error
  /rate[ _-]?limit/i,
  // Generic HTTP 429 status text
  /too many requests/i,
  // Gemini 429 status field
  /RESOURCE_EXHAUSTED/,
  // OpenAI insufficient quota (also 429)
  /insufficient_quota/i,
  /exceeded your current quota/i,
  // Claude 529:{"type":"overloaded_error","message":"Overloaded"}
  /overloaded_error/i,
];

/** Returns user-friendly message on rate-limit/quota/overload errors (with raw error), or null. */
export function classifyRateLimitError(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (!text) return null;
  if (!RATE_LIMIT_PATTERNS.some((re) => re.test(text))) return null;
  return `${RATE_LIMIT_MESSAGE}\n[Raw error] ${text}`;
}

export const OUTPUT_CAP_MESSAGE =
  "The configured max output tokens exceeds what this model allows. Lower or clear it in assistant settings (blank = provider default).";

// Invalid output cap — distinct from context overflow:
//   context overflow = input too long;
//   this class       = max_tokens value itself is out of range.
// Matches field name + out-of-range phrasing rather than a single keyword.
const OUTPUT_CAP_PATTERNS: RegExp[] = [
  // Zhipu GLM error: [1210][max_tokens invalid: range [1,131072]]
  /max_tokens\s*参数非法/i,
  // Common Chinese provider error variants
  /max[_-]?(?:tokens|output[_-]?tokens|completion[_-]?tokens)[^\n]{0,24}(?:参数错误|不合法|非法|取值范围|超出范围)/i,
  // Anthropic:"max_tokens: 200000 > 64000, which is the maximum allowed number of output tokens"
  /max_tokens[^\n]{0,80}maximum allowed/i,
  // OpenAI family: "max_tokens is too large" / "Invalid value for 'max_output_tokens'"
  /max[_-]?(?:tokens|output[_-]?tokens|completion[_-]?tokens)\D{0,20}(?:is too large|must be (?:less|at most|between)|exceeds the maximum)/i,
  /(?:invalid value|unsupported value)[^\n]{0,40}max[_-]?(?:tokens|output[_-]?tokens|completion[_-]?tokens)/i,
];

/** Returns actionable message on invalid max_tokens (with raw error), or null.
 *
 *  Must run AFTER classifyContextOverflowError: Anthropic's
 *  "input length and `max_tokens` exceed context limit" mentions max_tokens but is
 *  a context overflow error and must match that classifier first. */
export function classifyOutputCapError(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (!text) return null;
  if (!OUTPUT_CAP_PATTERNS.some((re) => re.test(text))) return null;
  return `${OUTPUT_CAP_MESSAGE}\n[Raw error] ${text}`;
}

export const OAUTH_CREDENTIAL_MESSAGE =
  "Subscription login credentials expired or failed to refresh. Please sign in again under Settings -> Models -> Providers.";

// Subscription (OAuth) credential resolution failure — refresh token rejected or missing.
// pi throws without deleting credentials, so every turn would otherwise show raw internal
// messages like "OAuth refresh failed for openai-codex: ...". These strings only come from
// our OAuth paths, so false-positive risk is zero.
//
const OAUTH_CREDENTIAL_PATTERNS: RegExp[] = [
  // pi auth/resolve.ts:`OAuth refresh failed for <id>` / `OAuth auth derivation failed for <id>`
  /OAuth (?:refresh|auth derivation) failed/i,
  // Host model-providers/auth/resolve.ts: `OAuth credential unavailable for <id>`
  /OAuth credential unavailable/i,
  // pi coding-agent session-level message
  /Credentials may have expired or network is unavailable/i,
  // pi coding-agent missing-credential message (agent-session._getRequiredRequestAuth) after logout;
  // pi IDs (kimi-coding, etc.) only come from our subscription registry.
  //
  /No API key found for (?:kimi-coding|openai-codex|github-copilot|xai|anthropic)/i,
];

/** Returns user-friendly message on OAuth credential failure, or null. */
export function classifyOAuthCredentialError(err: unknown): string | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  if (!text) return null;
  if (!OAUTH_CREDENTIAL_PATTERNS.some((re) => re.test(text))) return null;
  return `${OAUTH_CREDENTIAL_MESSAGE}\n[Raw error] ${text}`;
}
