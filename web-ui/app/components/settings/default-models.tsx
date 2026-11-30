// components/settings/default-models.tsx — Models > Scenario Models: per-scenario models and prompts.

import * as React from "react";
import { useTranslation } from "react-i18next";
import {
  Bot,
  FileClock,
  FileImage,
  Globe,
  NotebookText,
  RefreshCw,
  Settings2,
  Sparkles,
  WandSparkles,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { SegmentedTabs } from "~/components/ui/segmented-tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "~/components/ui/select";
import { getModelDisplayName } from "~/lib/display";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useAutosaveDraft } from "~/hooks/use-autosave-draft";
import { patchSettingsLocal } from "~/lib/settings-patch";
import { AutosaveStatusRow } from "~/components/settings/autosave-status";
import api from "~/services/api";
import type { Settings } from "~/types";
import {
  SettingsGroup,
  SettingsRow,
  SettingsRows,
  textValue,
} from "~/components/settings/shared";


type ModelKey =
  | "chatModelId"
  | "fastModelId"
  | "translateModeId"
  | "imageGenerationModelId"
  | "ocrModelId"
  | "compressModelId"
  | "promptOptimizeModelId";

/** Fallback tier: follows the active chat model when unset (prompt optimize / translate / compact).
 *  Fast model is silent when unset (title uses first message, no suggestions); OCR/image generation error when unset. */
const FALLBACK_MODEL_KEYS = new Set<ModelKey>([
  "promptOptimizeModelId",
  "translateModeId",
  "compressModelId",
]);

const DEFAULT_PROMPTS = {  titlePrompt: `I will give you some dialogue content in the \`<content>\` block.
You need to summarize the conversation between user and assistant into a short title.
1. The title language should be consistent with the user's primary language
2. Do not use punctuation or other special symbols
3. Reply directly with the title
4. Summarize using {locale} language
5. The title should not exceed 15 characters

<content>
{content}
</content>`,
  translatePrompt: `You are a translation expert, skilled in translating various languages, and maintaining accuracy, faithfulness, and elegance in translation.
Next, I will send you text. Please translate it into {target_lang}, and return the translation result directly, without adding any explanations or other content.

Please translate the <source_text> section:

<source_text>
{source_text}
</source_text>`,
  suggestionPrompt: `I will provide you with some chat content in the \`<content>\` block, including conversations between the User and the AI assistant.
You need to act as the **User** to reply to the assistant, generating 3~5 appropriate and contextually relevant responses to the assistant.

Rules:
1. Reply directly with suggestions, do not add any formatting, and separate suggestions with newlines, no need to add markdown list formats.
2. Use {locale} language.
3. Ensure each suggestion is valid.
4. Each suggestion should not exceed 18 characters.
5. Imitate the user's previous conversational style.
6. Act as a User, not an Assistant!

<content>
{content}
</content>`,
  ocrPrompt: `You are an OCR assistant.

Extract all visible text from the image and also describe any non-text elements (icons, shapes, arrows, objects, symbols, or emojis).

For each element, specify:
- The exact text (for text) or a short description (for non-text).
- For document-type content, please use markdown and latex format.
- If there are objects like buildings or characters, try to identify who they are.
- Its approximate position in the image (e.g., 'top left', 'center right', 'bottom middle').
- Its spatial relationship to nearby elements (e.g., 'above', 'below', 'next to', 'on the left of').

Keep the original reading order and layout structure as much as possible.
Do not interpret or translate-only transcribe and describe what is visually present.`,
  compressPrompt: `You are a conversation compression assistant. Compress the following conversation into a concise summary.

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
</conversation>`,
  promptOptimizePrompt: `You are an expert prompt engineer. You will be given a draft message that a user intends to send to an AI assistant. Your job is to refine it into a clear, well-structured, and effective prompt so the AI can understand it accurately and produce a better response. The draft may be a question, writing request, edit instruction, casual chat, or any everyday task.

## Optimization Principles

1. **Preserve original intent strictly; never fabricate details** — Refine only what the user actually wrote. Do not add unrequested requirements, drop stated points, or alter the core intent. Do not invent missing specifics (e.g. if they say "help me write an email", do not make up the recipient, topic, or tone). If the draft is already clear and well-phrased, return it as-is.

2. **Resolve ambiguity carefully** — Users often use vague references ("fix it", "handle that"). If conversation context is provided below and the draft clearly refers to it, resolve those references using the context; otherwise keep the original phrasing rather than guessing.

3. **Improve clarity and structure** — Smooth out rambling or disjointed phrasing. When the request has multiple parts (background, goals, constraints, desired format or tone), organize them with headings or numbered lists. For a simple one-line request, keep it concise without unnecessary scaffolding.

4. **Use precise, appropriate wording** — Replace vague verbs with concrete actions while matching the original register (keep formal requests polished and casual ones natural).

5. **Surface implicit expectations when clear** — If audience, tone, length, output format, or role is clearly implied by context, make it explicit without inventing unstated constraints.

6. **Keep the original language** — Respond in the same language as the user's draft. Do not translate or introduce unrequested languages.

7. **Preserve special content verbatim** — Keep template placeholders (e.g. {{name}}, {topic}, <url>, [date]), code blocks, data, formulas, and quotes unchanged. Only refine the surrounding instructions.

## Output Requirements

Output only the refined prompt itself. Do not include any preamble, explanation, wrapper quotes, or trailing notes — the output goes directly into the user's input box.`,
};

export function DefaultModelsSection({
  settings,
}: {
  settings: Settings;
  onSettings: (settings: Settings) => void;
}) {
  const { t } = useTranslation();
  // All roles on this page use the host engine; exclude workspace-only subscription providers (chatCapable=false).
  const allModels = settings.providers.flatMap((provider) =>
    provider.enabled && provider.oauthStatus?.chatCapable !== false
      ? (provider.models ?? []).map((model) => ({ ...model, providerName: provider.name }))
      : [],
  );
  // Image generation models live on providers that don't necessarily pass the chat test
  // (image-only providers like findcg gpt-image-2). Source them directly from enabled providers
  // and require an image-related capability marker (parity with images.tsx).
  const imageModels = settings.providers
    .filter((provider) => provider.enabled !== false)
    .flatMap((provider) =>
      (provider.models ?? [])
        .filter(
          (model) =>
            model.type === "IMAGE" ||
            model.outputModalities?.includes("IMAGE") ||
            model.tools?.some(
              (tool) => String(tool.type ?? "").toLowerCase() === "image_generation",
            ),
        )
        .map((model) => ({ ...model, providerName: provider.name })),
    );
  type Draft = {
    chatModelId: string;
    fastModelId: string;
    enableSuggestion: boolean;
    titleGenerationEnabled: boolean;
    translateModeId: string;
    imageGenerationModelId: string;
    ocrModelId: string;
    compressModelId: string;
    promptOptimizeModelId: string;
    promptOptimizePrompt: string;
    titlePrompt: string;
    translatePrompt: string;
    suggestionPrompt: string;
    ocrPrompt: string;
    compressPrompt: string;
  };
  type PromptKey =
    | "titlePrompt"
    | "translatePrompt"
    | "suggestionPrompt"
    | "ocrPrompt"
    | "compressPrompt"
    | "promptOptimizePrompt";
  const [draft, setDraft] = React.useState({
    chatModelId: textValue(settings.chatModelId),
    fastModelId: textValue(settings.fastModelId),
    enableSuggestion: settings.enableSuggestion !== false,
    titleGenerationEnabled: settings.titleGenerationEnabled !== false,
    translateModeId: textValue(settings.translateModeId),
    imageGenerationModelId: textValue(settings.imageGenerationModelId),
    ocrModelId: textValue(settings.ocrModelId),
    compressModelId: textValue(settings.compressModelId),
    promptOptimizeModelId: textValue(settings.promptOptimizeModelId),
    promptOptimizePrompt: textValue(settings.promptOptimizePrompt),
    titlePrompt: textValue(settings.titlePrompt),
    translatePrompt: textValue(settings.translatePrompt),
    suggestionPrompt: textValue(settings.suggestionPrompt),
    ocrPrompt: textValue(settings.ocrPrompt),
    compressPrompt: textValue(settings.compressPrompt),
  } satisfies Draft);
  const [editingPrompt, setEditingPrompt] = React.useState<PromptKey | null>(null);
  // Engine tab for the compaction prompt dialog (chat engine is editable; workspace pi engine is read-only).
  const [compressEngineTab, setCompressEngineTab] = React.useState<"chat" | "pi">("chat");
  // Fast model card has one Edit Prompt entry for both title and suggestion prompts, switched via `fastTab` inside the dialog.
  const [fastTab, setFastTab] = React.useState<"title" | "suggestion">("title");
  const [piCompactionPrompt, setPiCompactionPrompt] = React.useState<string | null>(null);
  // Active prompt key in the dialog: follows fastTab for fast model, or the card's own promptKey.
  const activePromptKey: PromptKey | null =
    editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt"
      ? fastTab === "suggestion"
        ? "suggestionPrompt"
        : "titlePrompt"
      : editingPrompt;
  // Fast model dialog includes per-subfeature enable switches (title generation / suggestions);
  // other cards are toggled via their model selector's unset state.
  const fastToggleKey: "enableSuggestion" | "titleGenerationEnabled" | null =
    activePromptKey === "titlePrompt"
      ? "titleGenerationEnabled"
      : activePromptKey === "suggestionPrompt"
        ? "enableSuggestion"
        : null;
  React.useEffect(() => {
    // Lazy-load the built-in pi compaction prompt on first dialog open and cache it.
    if (editingPrompt !== "compressPrompt" || piCompactionPrompt !== null) return;
    let cancelled = false;
    api
      .get<{ engines: Array<{ engine: string; prompt: string }> }>("settings/engine-compaction-prompts")
      .then((data) => {
        if (cancelled) return;
        setPiCompactionPrompt(data.engines.find((item) => item.engine === "pi")?.prompt ?? "");
      })
      .catch(() => {
        if (!cancelled) setPiCompactionPrompt("");
      });
    return () => {
      cancelled = true;
    };
  }, [editingPrompt, piCompactionPrompt]);
  // Debounced autosave via shared hook: flushes pending edits on unmount; backend merges fields.
  const autosave = useAutosaveDraft(
    async () => {
      await api.post("settings/default-models", draft);
      patchSettingsLocal(draft);
    },
    { delayMs: 500, onSaveError: (error) => toast.error((error as Error).message || t("settings:models.autosave_failed")) },
  );
  const patchDraft = (patch: Partial<Draft>) => {
    autosave.markDirty();
    setDraft((current) => ({ ...current, ...patch }));
  };
  const modelSelect = (key: ModelKey) => {
    const options = key === "imageGenerationModelId" ? imageModels : allModels;
    // Unset semantics by tier (matches backend):
    //   fallback (optimize/translate/compact) -> follow main model;
    //   silent (fast model) -> title uses first message, no suggestions;
    //   error (OCR/image gen) -> feature unavailable until configured.
    const showEmptyInTrigger = FALLBACK_MODEL_KEYS.has(key);
    const emptyLabel = FALLBACK_MODEL_KEYS.has(key)
      ? t("settings:models.not_set_fallback")
      : key === "fastModelId"
        ? t("settings:models.not_set")
        : t("settings:models.not_set_disabled");
    // Check if current value points to an existing model (across all providers, matching backend modelExists).
    // If it exists on a disabled provider, render a disabled option; if missing, treat as unset.
    const selected = settings.providers
      .flatMap((provider) => (provider.models ?? []).map((model) => ({ model, provider })))
      .find((entry) => entry.model.id === draft[key]);
    const listed = options.some((model) => model.id === draft[key]);
    return (
      <Select
        value={selected ? draft[key] : "__none"}
        onValueChange={(value) => patchDraft({ [key]: value === "__none" ? "" : value })}
      >
        <SelectTrigger className="w-full">
          <SelectValue>
            {/* Empty-string children suppresses Radix's selected-item text when unset; undefined restores it for real models. */}
            {selected ? undefined : showEmptyInTrigger ? undefined : ""}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="__none">{emptyLabel}</SelectItem>
          {selected && !listed ? (
            <SelectItem value={draft[key]}>
              {selected.provider.name} / {getModelDisplayName(selected.model.displayName, selected.model.modelId)}
            </SelectItem>
          ) : null}
          {options.map((model) => (
            <SelectItem key={`${key}-${model.id}`} value={model.id}>
              {model.providerName} / {getModelDisplayName(model.displayName, model.modelId)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  };
  const promptMeta: Record<PromptKey, { title: string; variables: string; defaultValue: string }> =
    {
      titlePrompt: {
        title: t("settings:models.prompt.title"),
        variables: t("settings:models.vars.title"),
        defaultValue: DEFAULT_PROMPTS.titlePrompt,
      },
      translatePrompt: {
        title: t("settings:models.prompt.translate"),
        variables: t("settings:models.vars.translate"),
        defaultValue: DEFAULT_PROMPTS.translatePrompt,
      },
      suggestionPrompt: {
        title: t("settings:models.prompt.suggestion"),
        variables: t("settings:models.vars.suggestion"),
        defaultValue: DEFAULT_PROMPTS.suggestionPrompt,
      },
      ocrPrompt: {
        title: t("settings:models.prompt.ocr"),
        variables: t("settings:models.vars.ocr"),
        defaultValue: DEFAULT_PROMPTS.ocrPrompt,
      },
      compressPrompt: {
        title: t("settings:models.prompt.compress"),
        variables: t("settings:models.vars.compress"),
        defaultValue: DEFAULT_PROMPTS.compressPrompt,
      },
      promptOptimizePrompt: {
        title: t("settings:models.prompt.optimize"),
        variables: t("settings:models.vars.optimize"),
        defaultValue: DEFAULT_PROMPTS.promptOptimizePrompt,
      },
    };
  const features: Array<{
    modelKey: ModelKey;
    promptKey?: PromptKey;
    icon: React.ComponentType<{ className?: string }>;
    title: string;
    description: string;
  }> = [
    {
      modelKey: "chatModelId",
      icon: Bot,
      title: t("settings:models.feature.chat.title"),
      description: t("settings:models.feature.chat.desc"),
    },
    {
      modelKey: "promptOptimizeModelId",
      promptKey: "promptOptimizePrompt",
      icon: Sparkles,
      title: t("settings:models.feature.optimize.title"),
      description: t("settings:models.feature.optimize.desc"),
    },
    {
      modelKey: "fastModelId",
      promptKey: "titlePrompt",
      icon: NotebookText,
      title: t("settings:models.feature.fast.title"),
      description: t("settings:models.feature.fast.desc"),
    },
    {
      modelKey: "translateModeId",
      promptKey: "translatePrompt",
      icon: Globe,
      title: t("settings:models.feature.translate.title"),
      description: t("settings:models.feature.translate.desc"),
    },
    {
      modelKey: "compressModelId",
      promptKey: "compressPrompt",
      icon: FileClock,
      title: t("settings:models.feature.compress.title"),
      description: t("settings:models.feature.compress.desc"),
    },
    {
      modelKey: "ocrModelId",
      promptKey: "ocrPrompt",
      icon: FileImage,
      title: t("settings:models.feature.ocr.title"),
      description: t("settings:models.feature.ocr.desc"),
    },
    {
      modelKey: "imageGenerationModelId",
      icon: WandSparkles,
      title: t("settings:models.feature.image.title"),
      description: t("settings:models.feature.image.desc"),
    },
  ];
  const activePrompt = activePromptKey ? promptMeta[activePromptKey] : null;

  return (
    <>
      <SettingsGroup
        description={t("settings:models.note")}
        action={<AutosaveStatusRow status={autosave.status} onRetry={() => void autosave.saveNow()} />}
      >
        <SettingsRows className="mt-2">
          {features.map((feature) => {
            const Icon = feature.icon;
            return (
              <SettingsRow
                key={feature.modelKey}
                label={
                  <span className="flex items-center gap-2">
                    <Icon className="size-4 shrink-0 text-[var(--ds-icon)]" />
                    {feature.title}
                  </span>
                }
                description={<span className="block pl-6">{feature.description}</span>}
                control={
                  <>
                    <div className="w-60">{modelSelect(feature.modelKey)}</div>
                    {/* Reserve equal width for scenarios without a prompt button so selects stay right-aligned. */}
                    {feature.promptKey ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setEditingPrompt(feature.promptKey ?? null)}
                        title={t("settings:models.edit_prompt")}
                        aria-label={t("settings:models.edit_prompt")}
                      >
                        <Settings2 className="size-4" />
                      </Button>
                    ) : (
                      <span className="size-8 shrink-0" aria-hidden="true" />
                    )}
                  </>
                }
              />
            );
          })}
        </SettingsRows>
      </SettingsGroup>
      <Dialog
        open={Boolean(editingPrompt)}
        onOpenChange={(open) => {
          if (open) return;
          setEditingPrompt(null);
          setCompressEngineTab("chat");
          setFastTab("title");
        }}
      >
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <div className="flex items-center justify-between gap-3 pr-8">
              <DialogTitle>{activePrompt?.title ?? t("settings:models.edit_prompt")}</DialogTitle>
              {fastToggleKey ? (
                <Switch
                  size="sm"
                  checked={draft[fastToggleKey]}
                  onCheckedChange={(checked) => patchDraft({ [fastToggleKey]: checked })}
                  aria-label={activePrompt?.title}
                />
              ) : null}
            </div>
            <DialogDescription>
              {activePromptKey === "compressPrompt" && compressEngineTab === "pi"
                ? t("settings:models.compress_engine.pi_note")
                : `${t("settings:models.variables_label")}${activePrompt?.variables ?? ""}`}
            </DialogDescription>
          </DialogHeader>
          {activePromptKey === "compressPrompt" ? (
            // Engine switcher for compaction prompt: chat engine is editable, workspace pi engine is built-in read-only.
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["chat", "pi"] as const).map((tab) => ({
                value: tab,
                label: t(`settings:models.compress_engine.${tab}`),
              }))}
              value={compressEngineTab}
              onChange={setCompressEngineTab}
            />
          ) : null}
          {editingPrompt === "titlePrompt" || editingPrompt === "suggestionPrompt" ? (
            // Title/suggestion prompt switcher for the fast model dialog.
            <SegmentedTabs
              size="sm"
              className="self-start"
              aria-label={activePrompt?.title}
              items={(["title", "suggestion"] as const).map((tab) => ({
                value: tab,
                label: t(`settings:models.fast_tab.${tab}`),
              }))}
              value={fastTab}
              onChange={setFastTab}
            />
          ) : null}
          {activePromptKey ? (
            activePromptKey === "compressPrompt" && compressEngineTab === "pi" ? (
              <Textarea
                value={piCompactionPrompt ?? "…"}
                readOnly
                className="h-[420px] font-mono text-xs opacity-80"
              />
            ) : (
              <Textarea
                value={draft[activePromptKey]}
                onChange={(event) => patchDraft({ [activePromptKey]: event.target.value })}
                className="h-[420px] font-mono text-xs"
              />
            )
          ) : null}
          <DialogFooter>
            {activePromptKey && !(activePromptKey === "compressPrompt" && compressEngineTab === "pi") ? (
              <Button
                type="button"
                variant="tertiary"
                onClick={() => patchDraft({ [activePromptKey]: promptMeta[activePromptKey].defaultValue })}
              >
                <RefreshCw className="size-4" />
                {t("settings:models.reset_default")}
              </Button>
            ) : null}
            <Button
              type="button"
              onClick={() => {
                setEditingPrompt(null);
                setCompressEngineTab("chat");
                setFastTab("title");
              }}
            >
              {t("settings:models.done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
