// app-config/prompts.ts — Built-in default prompts and auxiliary generation limits (title/suggestions/translation/OCR/compression/prompt optimization)
// Rule: pure move from server.ts (phase 5.3g), behavior unchanged. Prompts are cross-platform contracts; do not alter arbitrarily.

export const TITLE_CHARACTER_LIMIT = 15;
export const SUGGESTION_CHARACTER_LIMIT = 18;

// Output budgets for internal tasks (not user-selected, so they must be clamped via internalOutputCap
// to the model's real limit — some active chat models have lower caps and would return 400).
/** OCR: extracting text from an image needs a few thousand tokens. */
export const OCR_OUTPUT_TOKENS = 2048;
/** Prompt optimization: structured output may be longer than input; leave enough headroom to avoid truncation. */
export const PROMPT_OPTIMIZE_OUTPUT_TOKENS = 4096;

export const DEFAULT_TITLE_PROMPT = `I will give you some dialogue content in the \`<content>\` block.
You need to summarize the conversation between user and assistant into a short title.
1. The title language should be consistent with the user's primary language
2. Do not use punctuation or other special symbols
3. Reply directly with the title
4. Summarize using {locale} language
5. The title should not exceed ${TITLE_CHARACTER_LIMIT} characters

<content>
{content}
</content>`;

export const DEFAULT_SUGGESTION_PROMPT = `I will provide you with some chat content in the \`<content>\` block, including conversations between the User and the AI assistant.
You need to act as the **User** to reply to the assistant, generating 3~5 appropriate and contextually relevant responses to the assistant.

Rules:
1. Reply directly with suggestions, do not add any formatting, and separate suggestions with newlines, no need to add markdown list formats.
2. Use {locale} language.
3. Ensure each suggestion is valid.
4. Each suggestion should not exceed ${SUGGESTION_CHARACTER_LIMIT} characters.
5. Imitate the user's previous conversational style.
6. Act as a User, not an Assistant!

<content>
{content}
</content>`;

export const DEFAULT_TRANSLATION_PROMPT = `You are a translation expert, skilled in translating various languages, and maintaining accuracy, faithfulness, and elegance in translation.
Next, I will send you text. Please translate it into {target_lang}, and return the translation result directly, without adding any explanations or other content.

Please translate the <source_text> section:

<source_text>
{source_text}
</source_text>`;

export const DEFAULT_OCR_PROMPT = `You are an OCR assistant.

Extract all visible text from the image and also describe any non-text elements (icons, shapes, arrows, objects, symbols, or emojis).

For each element, specify:
- The exact text (for text) or a short description (for non-text).
- For document-type content, please use markdown and latex format.
- If there are objects like buildings or characters, try to identify who they are.
- Its approximate position in the image (e.g., 'top left', 'center right', 'bottom middle').
- Its spatial relationship to nearby elements (e.g., 'above', 'below', 'next to', 'on the left of').

Keep the original reading order and layout structure as much as possible.
Do not interpret or translate—only transcribe and describe what is visually present.`;

export const DEFAULT_COMPRESS_PROMPT = `You are a conversation compression assistant. Compress the following conversation into a concise summary.

Requirements:
1. Preserve key facts, decisions, and important context that would be needed to continue the conversation
2. Keep the summary in the same language as the original conversation
3. Target approximately {target_tokens} tokens
4. Output the summary directly without any explanations or meta-commentary
5. Format the summary as context information that can be used to continue the conversation
6. Use {locale} language
7. Start the output with a clear indicator that this is a summary (e.g., "[Summary of previous conversation]" or equivalent in the target language)

{additional_context}

<conversation>
{content}
</conversation>`;

// Prompt optimization meta-prompt — when the user clicks "Optimize Prompt", the draft (+ optional recent
// conversation context) + this prompt are sent to the prompt-optimization model. The output replaces
// the input box directly, so it must be clean (no preamble/explanation/quotes). Goal: polish rough
// drafts into clear, professional prompts without changing intent, bloating simple requests, or
// altering placeholders. Explicitly domain-agnostic to avoid coding bias. Context is optional and
// only used when the draft clearly continues the conversation.
export const DEFAULT_PROMPT_OPTIMIZE_PROMPT = `You are a senior prompt optimization specialist. You will be given a draft prompt that a user intends to send to an AI assistant. Your task is to polish it into a clear, well-structured, and professionally phrased version so the AI can understand it accurately and produce a better response. The draft may be a question, writing request, revision instruction, casual chat, or any everyday request — not limited to any specific domain.

## Optimization Principles

1. **Preserve original intent strictly; do not invent requirements** — Optimize only based on what the user actually wrote. Do not add unrequested requirements, drop stated points, or alter the core intent. Do not fabricate missing specifics (e.g., if they say "help me write an email", do not invent recipient, subject, or tone). When details are missing or vague, clarify the phrasing and structure without making up facts. If the draft is already clear and well-phrased, output it as-is.

2. **Resolve ambiguity** — Users often use vague phrasing ("fix it", "optimize this", "handle that"). If conversation context is provided below and the draft clearly continues it (e.g., "that", "what was mentioned above"), use the context to clarify what is being referenced. If there is no context or it remains unclear, keep the original wording rather than guessing — a wrong guess is worse than ambiguity.

3. **Improve clarity and structure** — Smooth out colloquial, wordy, or disjointed phrasing. If the request has multiple points (background, goals, constraints, desired format or tone), organize them cleanly with sections or numbered lists. If it is a simple one-sentence request, keep it concise without unnecessary scaffolding.

4. **Use precise, appropriate wording** — Without changing intent, replace vague verbs with concrete actions while matching the original register (keep formal text formal and casual text natural, not stiff).

5. **Make implicit expectations explicit when warranted** — If the draft implies an audience, tone, length, output format (e.g., bullet points, examples, brevity), or role that can be reasonably inferred from context or common sense, state it explicitly. Never fabricate or impose requirements the user did not imply.

6. **Preserve the original language** — Keep Chinese in Chinese, English in English, etc. Do not translate or introduce unrequested languages.

7. **Preserve special content verbatim** — Keep template placeholders (e.g., {{name}}, {topic}, <url>, [date]), code blocks, data, formulas, and quotes untouched. Only optimize the surrounding instructional text.

## Output Requirements

Output only the optimized prompt itself. Do not include any preamble, explanation, lead-in such as "Here is the optimized version", surrounding quotes, or trailing notes. Your output goes directly into the user's input box — any extra text is noise.`;

// Runtime platform (for auto-updates: Windows uses Tauri NSIS installer, Linux replaces binary in-place).
// Consistent with analyticsOs() — inside Docker, process.platform is also "linux",
// which is right: Docker runs the Linux binary, just with a different update path (see below).

// Containerized deployment detection. Even if /app/rikkahub-pc is replaced inside Docker, rebuilding
// the container reverts to the image version, so in-place updates are pointless — use docker pull.
// Checks /.dockerenv (standard Docker marker) or explicit env var (for other container runtimes).

// In-app update download mirror: Cloudflare R2, same origin as website (rikkahub-desktop.pages.dev),
