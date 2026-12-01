// model-providers/auth/shaping.ts — Request shaping declarations for subscription providers.
// Declarative only: header/body additions, removals, and overrides applied by a single interpreter.

export interface ProviderShaping {
  /** Headers to ensure (??= semantics: never overwrite explicit engine/user values). */
  ensureHeaders?: Record<string, string>;
  /** Headers derived from OAuthCredential fields (??= semantics; omitted if field is missing). */
  credentialHeaders?: Record<string, string>;
  /** Body fields to delete (e.g. Codex max_output_tokens). */
  dropBodyFields?: string[];
  /** Body fields to force-append (e.g. Codex include list). */
  mergeBody?: Record<string, unknown>;
  /** Endpoint requires SSE streaming: non-streaming auxiliary calls must collect via stream instead of stream:false. */
  streamingOnly?: boolean;
  /** Context-dependent dynamic headers (e.g. Copilot X-Initiator / Openai-Intent / Copilot-Vision-Request). */
  dynamicHeaders?: (context: ShapingContext) => Record<string, string>;
  /** Whether to auto-enable the provider upon successful OAuth login. */
  autoEnable?: boolean;
}

/** Request context for dynamic headers. Computed from messages in generation; defaults to user-initiated, no images. */
export interface ShapingContext {
  /** Role of the last message; non-"user" is treated as agent-initiated (Copilot X-Initiator). */
  lastMessageRole?: string;
  /** Whether the request contains images (Copilot-Vision-Request). */
  hasImages?: boolean;
}

/** Copilot dynamic headers (mirrors pi api/github-copilot-headers.ts). */
function copilotDynamicHeaders(context: ShapingContext): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Initiator": context.lastMessageRole && context.lastMessageRole !== "user" ? "agent" : "user",
    "Openai-Intent": "conversation-edits",
  };
  if (context.hasImages) headers["Copilot-Vision-Request"] = "true";
  return headers;
}

export const OAUTH_PROVIDER_SHAPING: Record<string, ProviderShaping> = {
  // Codex backend: Responses API with official client shaping.
  "openai-codex": {
    ensureHeaders: {
      "OpenAI-Beta": "responses=experimental",
      originator: "rikkahub",
    },
    // Mirrors pi buildBaseCodexHeaders: accountId extracted from access JWT chatgpt_account_id claim.
    credentialHeaders: { "chatgpt-account-id": "accountId" },
    dropBodyFields: ["max_output_tokens"],
    mergeBody: { include: ["reasoning.encrypted_content"] },
    streamingOnly: true,
    autoEnable: true,
  },
  // Kimi Coding: Anthropic protocol using Authorization: Bearer instead of x-api-key.
  "kimi-coding": {
    autoEnable: true,
  },
  // GitHub Copilot: static headers kept in sync with pi auth/oauth/github-copilot.ts.
  "github-copilot": {
    ensureHeaders: {
      "User-Agent": "GitHubCopilotChat/0.35.0",
      "Editor-Version": "vscode/1.107.0",
      "Editor-Plugin-Version": "copilot-chat/0.35.0",
      "Copilot-Integration-Id": "vscode-chat",
      "X-GitHub-Api-Version": "2026-06-01",
    },
    dynamicHeaders: copilotDynamicHeaders,
    autoEnable: true,
  },
  xai: { autoEnable: true },
  anthropic: { autoEnable: true },
};

export function shapingFor(flowId: string): ProviderShaping {
  return OAUTH_PROVIDER_SHAPING[flowId] ?? {};
}

/** Apply shaping declaration to headers (??= semantics) and body (after body build, before applyCustomBody). */
export function applyShaping(
  flowId: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  credential?: Record<string, unknown> | null,
  context?: ShapingContext,
): void {
  const shaping = shapingFor(flowId);
  if (shaping.ensureHeaders) {
    for (const [key, value] of Object.entries(shaping.ensureHeaders)) {
      headers[key] ??= value;
    }
  }
  if (shaping.dynamicHeaders) {
    for (const [key, value] of Object.entries(shaping.dynamicHeaders(context ?? {}))) {
      headers[key] ??= value;
    }
  }
  if (shaping.credentialHeaders && credential) {
    for (const [header, field] of Object.entries(shaping.credentialHeaders)) {
      const value = credential[field];
      if (typeof value === "string" && value) headers[header] ??= value;
    }
  }
  if (shaping.dropBodyFields) {
    for (const field of shaping.dropBodyFields) {
      delete body[field];
    }
  }
  if (shaping.mergeBody) {
    for (const [key, value] of Object.entries(shaping.mergeBody)) {
      // Array fields like include: merge and deduplicate instead of overwriting.
      if (Array.isArray(value) && Array.isArray(body[key])) {
        body[key] = [...new Set([...(body[key] as unknown[]), ...value])];
      } else {
        body[key] ??= value;
      }
    }
  }
}
