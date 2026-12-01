// provider-errors.test.ts — Regression tests for provider error classification (context overflow, rate limit, output cap, OAuth).

import { describe, expect, test } from "bun:test";
import {
  CONTEXT_OVERFLOW_MESSAGE,
  OAUTH_CREDENTIAL_MESSAGE,
  OUTPUT_CAP_MESSAGE,
  RATE_LIMIT_MESSAGE,
  classifyContextOverflowError,
  classifyOAuthCredentialError,
  classifyOutputCapError,
  classifyRateLimitError,
} from "./provider-errors";

describe("classifyContextOverflowError", () => {
  const overflowSamples = [
    // OpenAI official
    'OpenAI 400: {"error":{"message":"This model\'s maximum context length is 128000 tokens. However, your messages resulted in 152340 tokens.","type":"invalid_request_error","code":"context_length_exceeded"}}',
    // DeepSeek (OpenAI-compatible)
    "DeepSeek 400: This model's maximum context length is 65536 tokens. However, you requested 90000 tokens.",
    // Claude
    'Claude 400: {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210145 tokens > 200000 maximum"}}',
    'Claude 400: {"type":"error","error":{"type":"invalid_request_error","message":"input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000"}}',
    // Gemini
    "Gemini 400: The input token count (1189529) exceeds the maximum number of tokens allowed (1048576).",
    // Generic OpenAI-compatible gateway phrasing
    "OpenRouter 400: This request exceeds the context window of the model.",
  ];
  test.each(overflowSamples)("matches: %s", (sample) => {
    expect(classifyContextOverflowError(new Error(sample))).toBe(CONTEXT_OVERFLOW_MESSAGE);
  });

  const normalSamples = [
    "OpenAI 401: Incorrect API key provided",
    "OpenAI 429: Rate limit reached for tokens per min (TPM): Limit 30000, Used 29000",
    "Claude 529: overloaded_error",
    "Gemini 400: User location is not supported for the API use.",
    "fetch failed: ECONNRESET",
    // Defensive check: normal token discussion must not match
    "some response mentioning tokens and context in passing",
  ];
  test.each(normalSamples)("does not match: %s", (sample) => {
    expect(classifyContextOverflowError(new Error(sample))).toBeNull();
  });

  test("handles non-Error input safely", () => {
    expect(classifyContextOverflowError(null)).toBeNull();
    expect(classifyContextOverflowError(undefined)).toBeNull();
    expect(classifyContextOverflowError("prompt is too long: 1 > 0")).toBe(CONTEXT_OVERFLOW_MESSAGE);
  });
});

describe("classifyRateLimitError", () => {
  const rateLimitSamples = [
    // OpenAI 429 (rate limit) and insufficient_quota
    'OpenAI 429: {"error":{"message":"Rate limit reached for tokens per min (TPM): Limit 30000, Used 29000","type":"tokens","code":"rate_limit_exceeded"}}',
    'OpenAI 429: {"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","code":"insufficient_quota"}}',
    // Claude 429 and 529 overloaded
    'Claude 429: {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
    'Claude 529: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    // Gemini 429
    'Gemini 429: {"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}',
    // Gateway returning HTTP status text only
    "SomeGateway 429: Too Many Requests",
  ];
  test.each(rateLimitSamples)("matches: %s", (sample) => {
    const result = classifyRateLimitError(new Error(sample));
    expect(result).toStartWith(RATE_LIMIT_MESSAGE);
    // Preserve raw error (often contains retry-after / quota details)
    expect(result).toContain(sample);
  });

  const normalSamples = [
    "OpenAI 401: Incorrect API key provided",
    "OpenAI 400: context_length_exceeded",
    "Gemini 400: User location is not supported for the API use.",
    "fetch failed: ECONNRESET",
    "Response header timeout: no upstream response within 600s",
  ];
  test.each(normalSamples)("does not match: %s", (sample) => {
    expect(classifyRateLimitError(new Error(sample))).toBeNull();
  });

  test("handles non-Error input safely", () => {
    expect(classifyRateLimitError(null)).toBeNull();
    expect(classifyRateLimitError(undefined)).toBeNull();
  });
});

// 2026-09-09: Zhipu GLM-5.3 rejected 1M max_tokens; map opaque error codes to actionable guidance.
describe("classifyOutputCapError", () => {
  const capSamples = [
    // Zhipu (raw upstream error, Anthropic-compatible endpoint)
    'Claude 400: {"type":"error","error":{"type":"invalid_request_error","code":"1210","message":"[1210][max_tokens参数非法：限制数值范围[1,131072]][202609092146352c28dbfec858417b]"}}',
    // Anthropic official
    'Claude 400: {"type":"error","error":{"message":"max_tokens: 200000 > 64000, which is the maximum allowed number of output tokens"}}',
    // OpenAI family
    "OpenAI 400: max_tokens is too large: 200000. This model supports at most 128000 completion tokens",
    'OpenAI 400: {"error":{"message":"Invalid value for \'max_output_tokens\': must be between 16 and 128000"}}',
    // Other Chinese upstream variants
    "Ark 400: max_tokens 参数错误,取值范围为 [1, 32768]",
  ];
  test.each(capSamples)("matches: %s", (sample) => {
    const result = classifyOutputCapError(new Error(sample));
    expect(result).toStartWith(OUTPUT_CAP_MESSAGE);
    // Preserve raw error so the user can see the valid range.
    expect(result).toContain(sample);
  });

  const normalSamples = [
    "OpenAI 401: Incorrect API key provided",
    "OpenAI 429: Rate limit reached for tokens per min (TPM)",
    "OpenAI 400: context_length_exceeded",
    "fetch failed: ECONNRESET",
    // Defensive check: normal max_tokens discussion must not match
    "assistant explaining what max_tokens means in an answer",
  ];
  test.each(normalSamples)("does not match: %s", (sample) => {
    expect(classifyOutputCapError(new Error(sample))).toBeNull();
  });

  test("does not steal context-overflow classification when message mentions max_tokens", () => {
    // Anthropic mentions max_tokens here, but the root cause is input length (context overflow first).
    const compound =
      'Claude 400: {"type":"error","error":{"message":"input length and `max_tokens` exceed context limit: 195000 + 8192 > 200000"}}';
    expect(classifyContextOverflowError(new Error(compound))).toBe(CONTEXT_OVERFLOW_MESSAGE);
    const chained = classifyContextOverflowError(new Error(compound)) ?? classifyOutputCapError(new Error(compound));
    expect(chained).toBe(CONTEXT_OVERFLOW_MESSAGE);
  });

  test("handles non-Error input safely", () => {
    expect(classifyOutputCapError(null)).toBeNull();
    expect(classifyOutputCapError(undefined)).toBeNull();
    expect(classifyOutputCapError("max_tokens参数非法：限制数值范围[1,131072]")).toStartWith(OUTPUT_CAP_MESSAGE);
  });
});

describe("classifyOAuthCredentialError", () => {
  const positives = [
    // pi auth/resolve.ts:`OAuth refresh failed for <piId>: <cause>`
    "OAuth refresh failed for openai-codex: Kimi Code token refresh unauthorized (status 401)",
    "OAuth auth derivation failed for anthropic: boom",
    // Host model-providers/auth/resolve.ts
    "OAuth credential unavailable for 98d0557b-0700-41e5-b1d6-ee875a53ae5a",
    // pi coding-agent session message
    'Authentication failed for "openai-codex". Credentials may have expired or network is unavailable. Run \'/login openai-codex\' to re-authenticate.',
    // pi coding-agent missing-credentials message
    "No API key found for kimi-coding.\n\nUse /login to log into a provider via OAuth or API key.",
  ];
  test.each(positives)("matches expired-credential message: %s", (sample) => {
    expect(classifyOAuthCredentialError(new Error(sample))).toStartWith(OAUTH_CREDENTIAL_MESSAGE);
  });

  test("does not misclassify generic auth/network errors or missing apiKey", () => {
    for (const sample of [
      "401 Unauthorized: invalid api key",
      "fetch failed: ECONNREFUSED",
      // pi ModelRegistry phrasing for an apiKey provider (not in subscription registry)
      'No API key found for "some-api-key-provider"',
      "No API key found for provider openai",
      "429 Too Many Requests",
    ]) {
      expect(classifyOAuthCredentialError(new Error(sample))).toBeNull();
    }
  });

  test("handles non-Error input safely", () => {
    expect(classifyOAuthCredentialError(null)).toBeNull();
    expect(classifyOAuthCredentialError(undefined)).toBeNull();
    expect(classifyOAuthCredentialError("OAuth refresh failed for kimi-coding")).toStartWith(OAUTH_CREDENTIAL_MESSAGE);
  });
});
