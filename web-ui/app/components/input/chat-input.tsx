import * as React from "react";

import { ArrowUp, File, FileDown, Image, LoaderCircle, Mic, PhoneCall, Plus, Scissors, Sparkles, Square, TriangleAlert, Undo2, Video, X, Zap } from "lucide-react";
import { startMicCapture } from "~/lib/voice/mic-capture";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";

import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import { ModelList } from "~/components/input/model-list";
import { SearchPickerButton } from "~/components/input/search-picker";
import { AgentModePicker, AgentPlanModeBanner } from "~/components/input/agent-mode-picker";
import { MemoryBadge } from "~/components/memory/memory-badge";
import { ExtensionPickerButton } from "~/components/input/extension-picker";
import { CommandHighlightOverlay, SlashCommandMenu, TEXTAREA_METRICS } from "~/components/input/slash-command-menu";
import { WorkspacePermissionPicker } from "~/components/input/workspace-permission-picker";
import { WorkspaceFilesButton } from "~/components/input/workspace-files-button";
import { useSlashCommand } from "~/hooks/use-slash-command";
import { parseSlashCommand, type SlashCommandDto } from "~/lib/slash-commands";
import { useChatInputStore, useSettingsStore } from "~/stores";
import { Button } from "~/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "~/components/ui/dropdown-menu";
import { Textarea } from "~/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "~/components/ui/tooltip";
import { resolveFileUrl } from "~/lib/files";
import { DOCUMENT_UPLOAD_ACCEPT, uploadFilesToDraft } from "~/lib/upload";
import { cn } from "~/lib/utils";
import api, { appendWebAuthQuery } from "~/services/api";
import type { ExtractionStatusDto, UIMessagePart } from "~/types";

export interface ChatInputProps {
  value: string;
  attachments: UIMessagePart[];
  suggestions?: string[];
  ready?: boolean;
  disabled?: boolean;
  isGenerating?: boolean;
  isEditing?: boolean;
  onValueChange: (value: string) => void;
  onAddParts: (parts: UIMessagePart[]) => void;
  shouldDeleteFileOnRemove?: (part: UIMessagePart) => boolean;
  onRemovePart: (index: number, part: UIMessagePart) => Promise<void> | void;
  onSend: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onCancelEdit?: () => void;
  onSuggestionClick?: (suggestion: string) => void;
  onExportConversation?: (includeReasoning: boolean) => void;
  onCompressConversation?: () => void;
  /** Toggle voice mode (passed by parent only when the selected ASR service supports server-VAD; otherwise hidden). */
  onToggleVoiceMode?: () => void;
  /** Whether voice mode is active (controls button highlight). */
  voiceModeActive?: boolean;
  /** Slash commands available in the current environment (authoritative from GET /api/commands; omitted/empty =
   *  command surface disabled, no suggestions/highlighting/interception). */
  slashCommands?: SlashCommandDto[];
  /** Intercept and execute a slash command (called on full command submit; clears input without sending a message).
   *  In-flight status and feedback are handled by the executor (e.g. compacting notice/toast), not the send button.
   *  Returns Promise<boolean>: true/undefined = accepted (keep input cleared),
   *  false/throw = rejected (restore original command text to input). */
  onSlashCommand?: (name: string, argument: string) => Promise<boolean | void> | boolean | void;
  /** Toggle clear-context action (aligned with Android: click again to undo). */
  // Returns plain text of recent turns as context for prompt optimization (so the optimizer resolves references).
  // Returns empty string when there is no prior conversation. Called only on "Optimize prompt" click.
  getOptimizeContext?: () => string;
  /** Current conversation ID (backend falls back to this conversation's model if no dedicated optimizer model is configured;
   *  null on new chat page -> falls back to global default chat model). Consumed only on click, not during render. */
  conversationId?: string | null;
  /** Message send queue preview (items queued while generating). Parent passes null when empty/no conversation.
   *  Passed as a slot from the parent: rendered in the attached strip above the input card,
   *  while its data source and API calls stay in the conversation layer. */
  queueSlot?: React.ReactNode;
  className?: string;
}

const IMAGE_UPLOAD_ACCEPT = "image/*";

const SLASH_MENU_ID = "chat-slash-command-menu";
const EMPTY_SLASH_COMMANDS: SlashCommandDto[] = [];

function websocketApiUrl(path: string) {
  const base = window.location.origin.replace(/^http/i, "ws");
  // WebSocket cannot send an Authorization header; pass token via access_token query param when web auth is enabled
  return `${base}${appendWebAuthQuery(`/api/${path.replace(/^\/+/, "")}`)}`;
}

function partLabel(part: UIMessagePart, t: (key: string) => string): string {
  switch (part.type) {
    case "document":
      return part.fileName;
    case "image":
      return t("chat.attachment_image");
    case "video":
      return t("chat.attachment_video");
    case "audio":
      return t("chat.attachment_audio");
    default:
      return t("chat.attachment_file");
  }
}

function partIcon(part: UIMessagePart) {
  switch (part.type) {
    case "image":
      return <Image className="size-3.5" />;
    case "video":
      return <Video className="size-3.5" />;
    case "audio":
      return <Mic className="size-3.5" />;
    case "document":
      return <File className="size-3.5" />;
    default:
      return <File className="size-3.5" />;
  }
}

function getPartFileId(part: UIMessagePart): number | null {
  const value = part.metadata?.fileId;
  return typeof value === "number" ? value : null;
}

// PC always enables "paste long text as file" with a 5000-char threshold. Intentionally ignores
// displaySetting.pasteLongTextAsFile/pasteLongTextThreshold (Android-only settings that may be
// overwritten by Android backup imports). Both fields are still persisted and preserved in backups.
const PASTE_LONG_TEXT_THRESHOLD = 5000;

/** Determinate progress ring. percent=null spins indeterminately (preparing or formats without per-page progress);
 *  otherwise draws an arc proportional to percent. */
function ProgressRing({ percent }: { percent: number | null }) {
  const radius = 5;
  const circumference = 2 * Math.PI * radius;
  if (percent == null) {
    return (
      <svg className="size-3.5 shrink-0 animate-spin text-primary" viewBox="0 0 14 14">
        <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
        <circle
          cx="7"
          cy="7"
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={`${circumference * 0.3} ${circumference}`}
          strokeLinecap="round"
        />
      </svg>
    );
  }
  const clamped = Math.max(0, Math.min(100, percent));
  return (
    <svg className="size-3.5 shrink-0 -rotate-90 text-primary" viewBox="0 0 14 14">
      <circle cx="7" cy="7" r={radius} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <circle
        cx="7"
        cy="7"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - clamped / 100)}
        strokeLinecap="round"
      />
    </svg>
  );
}

/** Polls background text-extraction status for an attachment. After upload returns, the server extracts text
 *  in a child process; this polls files/:id/extraction every 600ms until a terminal state (done/empty/failed/none). */
function useExtractionStatus(fileId: number | null, isDocument: boolean): ExtractionStatusDto | null {
  const [status, setStatus] = React.useState<ExtractionStatusDto | null>(null);
  React.useEffect(() => {
    if (fileId == null || !isDocument) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = async () => {
      try {
        const next = await api.get<ExtractionStatusDto>(`files/${fileId}/extraction`);
        if (cancelled) return;
        setStatus(next);
        if (next.status === "pending") timer = setTimeout(poll, 600);
      } catch {
        // File deleted or network error: stop polling, restore normal chip style, and let send fall back
        if (!cancelled) setStatus(null);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [fileId, isDocument]);
  return status;
}

/** Extraction status indicator on an attachment chip: parsing = progress ring (per-page % for PDF, indeterminate
 *  otherwise); failed/empty = hoverable warning badge; done/none = nothing rendered.
 *  Syncs parsing state into chat-input store's parsingFileIds so the send gate shares the exact same source. */
function ExtractionBadge({ part }: { part: UIMessagePart }) {
  const { t } = useTranslation("input");
  const fileId = getPartFileId(part);
  const status = useExtractionStatus(fileId, part.type === "document");
  const setPartParsing = useChatInputStore((state) => state.setPartParsing);
  const parsing = status?.status === "pending";
  React.useEffect(() => {
    if (fileId == null) return;
    setPartParsing(fileId, parsing);
    if (parsing) return () => setPartParsing(fileId, false); // clear on unmount (attachment removed)
  }, [fileId, parsing, setPartParsing]);
  if (!status) return null;
  if (status.status === "pending") {
    const hasPageProgress = status.done != null && status.total != null && status.total > 0;
    const percent = hasPageProgress ? Math.round((status.done! / status.total!) * 100) : null;
    const title = hasPageProgress
      ? t("chat.parsing_progress", { done: status.done, total: status.total })
      : t("chat.parsing");
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex items-center">
            <ProgressRing percent={percent} />
          </span>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
    );
  }
  if (status.status === "failed" || status.status === "empty") {
    const title = t(status.status === "failed" ? "chat.extraction_failed" : "chat.extraction_empty");
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex items-center text-warning">
            <TriangleAlert className="size-3.5 shrink-0" />
          </span>
        </TooltipTrigger>
        <TooltipContent>{title}</TooltipContent>
      </Tooltip>
    );
  }
  return null;
}

function ChatInputInner({
  value,
  attachments,
  suggestions = [],
  ready = true,
  disabled = false,
  isGenerating = false,
  isEditing = false,
  onValueChange,
  onAddParts,
  shouldDeleteFileOnRemove,
  onRemovePart,
  onSend,
  onStop,
  onCancelEdit,
  onSuggestionClick,
  onExportConversation,
  onCompressConversation,
  onToggleVoiceMode,
  voiceModeActive = false,
  slashCommands,
  onSlashCommand,
  getOptimizeContext,
  conversationId,
  queueSlot,
  className,
}: ChatInputProps) {
  const { t } = useTranslation("input");
  const sendOnEnter = useSettingsStore(
    (state) => state.settings?.displaySetting.sendOnEnter ?? true,
  );
  const { currentAssistant, settings } = useCurrentAssistant();

  const quickMessages = React.useMemo(() => {
    const ids = currentAssistant?.quickMessageIds;
    const allQuickMessages = settings?.quickMessages ?? [];
    if (!Array.isArray(ids) || ids.length === 0 || allQuickMessages.length === 0) {
      return [] as QuickMessageOption[];
    }
    const idSet = new Set(ids);
    return allQuickMessages
      .filter((qm) => idSet.has(qm.id))
      .map((qm) => ({
        title: qm.title.trim() || t("chat.quick_message_default_title"),
        content: qm.content.trim(),
      }))
      .filter((item): item is QuickMessageOption => item.content.length > 0);
  }, [currentAssistant?.quickMessageIds, settings?.quickMessages, t]);

  const imageInputRef = React.useRef<HTMLInputElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);

  // ── Input height resize handle ──────────────────────────────────────
  // Users can drag the top edge vertically to resize the input (persisted to displaySetting across
  // sessions/restarts). Updates local dragHeight smoothly during drag and commits once on release;
  // store updates via SSE.
  const chatInputHeight = useSettingsStore(
    (state) => state.settings?.displaySetting.chatInputHeight ?? null,
  );
  const [dragHeight, setDragHeight] = React.useState<number | null>(null);
  const dragStartRef = React.useRef<{ startY: number; startHeight: number } | null>(null);
  // Use dragHeight while dragging, otherwise persisted height; fallback to 60 when both are null.
  const effectiveHeight = dragHeight ?? chatInputHeight;
  const inputMinHeight = effectiveHeight ?? 60;
  const inputMaxHeight = Math.max(
    inputMinHeight,
    typeof window !== "undefined" ? window.innerHeight * 0.7 : 600,
  );
  const onResizePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startHeight = effectiveHeight ?? 60;
    dragStartRef.current = { startY: event.clientY, startHeight };
    setDragHeight(startHeight);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onResizePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    // Drag down (dy > 0) -> shrink height; drag up (dy < 0) -> grow height.
    const next = start.startHeight - (event.clientY - start.startY);
    const min = 60;
    const max = typeof window !== "undefined" ? window.innerHeight * 0.7 : 600;
    setDragHeight(Math.round(Math.min(Math.max(next, min), max)));
  };
  const onResizePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    const finalHeight = dragHeight;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (finalHeight != null && finalHeight !== chatInputHeight) {
      void api
        .post("settings/display", { chatInputHeight: finalHeight })
        .catch((err) => console.warn("[chat-input] save height failed", err));
    }
  };

  const [submitting, setSubmitting] = React.useState(false);
  const uploading = useChatInputStore((state) => state.uploading);
  const uploadProgress = useChatInputStore((state) => state.uploadProgress);
  const [uploadMenuOpen, setUploadMenuOpen] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [asrListening, setAsrListening] = React.useState(false);
  const asrSocketRef = React.useRef<WebSocket | null>(null);
  // Microphone capture is handled by shared mic-capture (same as voice mode); only hold its cleanup handle here.
  const asrCaptureRef = React.useRef<{ stop: () => void } | null>(null);
  // Prompt optimization: sends draft text to the optimizer model and replaces the input with the result.
  // Shows a persistent Undo button next to the optimize button (instead of a transient toast).
  // originalBeforeOptimize stores the original text and clears on re-optimize or send.
  // optimizeHint shows a subtle "model responding slowly" hint if still running after 8s.
  const [optimizing, setOptimizing] = React.useState(false);
  const [optimizeHint, setOptimizeHint] = React.useState<string | null>(null);
  const [originalBeforeOptimize, setOriginalBeforeOptimize] = React.useState<string | null>(null);

  const isEmpty = value.trim().length === 0 && attachments.length === 0;

  // Block sending while any draft attachment is still parsing (dims button + short-circuits send key; newline still works).
  // Only blocks in-progress parsing; failed/empty attachments can still be sent with server fallback.
  const parsingFileIds = useChatInputStore((state) => state.parsingFileIds);
  const hasParsingAttachments = React.useMemo(() => {
    if (parsingFileIds.length === 0) return false;
    return attachments.some((part) => {
      const fileId = getPartFileId(part);
      return fileId != null && parsingFileIds.includes(fileId);
    });
  }, [attachments, parsingFileIds]);

  // ── Slash commands ──────────────────────────────────────────────────
  // Disabled when attachments are present, when editing a past message, while generating,
  // or when the available command list is empty.
  const [imeComposing, setImeComposing] = React.useState(false);
  const commandOverlayRef = React.useRef<HTMLDivElement | null>(null);
  const slashEnabled =
    ready && !disabled && !isGenerating && !isEditing && attachments.length === 0 && Boolean(onSlashCommand);
  const availableSlashCommands = slashEnabled ? (slashCommands ?? EMPTY_SLASH_COMMANDS) : EMPTY_SLASH_COMMANDS;
  const slash = useSlashCommand({
    text: value,
    commands: availableSlashCommands,
    enabled: slashEnabled,
    onCompleteText: onValueChange,
  });
  // Full command match (shared by interception and highlighting); pause highlighting during IME composition
  // because transparent textarea text would hide the composition string.
  const parsedCommand = React.useMemo(
    () => (slashEnabled ? parseSlashCommand(value, availableSlashCommands) : null),
    [availableSlashCommands, slashEnabled, value],
  );
  const commandPainted = parsedCommand !== null && !imeComposing;
  // Sync mirror scroll position when mounted or text changes (textarea auto-scrolls while typing).
  React.useEffect(() => {
    const overlay = commandOverlayRef.current;
    const textarea = textareaRef.current;
    if (commandPainted && overlay && textarea) overlay.scrollTop = textarea.scrollTop;
  }, [commandPainted, value]);

  const canStop = ready && Boolean(onStop) && isGenerating && !disabled;
  // Fold parsing gate into canSend (dims send button and short-circuits keyboard send); canStop is unaffected.
  // Send queue: sending while generating queues the message (server FIFO) without interrupting the active stream.
  const canSend = ready && !disabled && !isEmpty && !hasParsingAttachments;
  // Allow uploads while generating so users can prepare the next prompt/attachments without interrupting the stream.
  // submitting and uploading remain mutually exclusive.
  const canUpload = ready && !disabled && !uploading && !submitting;
  const canSwitchModel = ready && !disabled && !isGenerating && !uploading && !submitting;
  const canUseQuickMessage = ready && !disabled && !uploading && !submitting;
  const canUseAsr = ready && !disabled && !isGenerating && !uploading && !submitting;
  const actionDisabled = submitting || uploading || (!canStop && !canSend);

  const releaseAsrResources = React.useCallback(() => {
    asrCaptureRef.current?.stop();
    asrCaptureRef.current = null;
  }, []);

  React.useEffect(() => {
    if (!canUpload) {
      setUploadMenuOpen(false);
    }
  }, [canUpload]);

  const handlePrimaryAction = React.useCallback(async () => {
    if (actionDisabled) {
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      // Send queue: non-empty input prefers Send (queues if generating); empty input falls back to Stop.
      // Typing means adding a follow-up, not stopping; the red stop button remains dedicated when input is empty.
      if (canSend) {
        // Slash commands are immediate actions (compact/clear, etc.) and cannot be queued while generating.
        if (parsedCommand && onSlashCommand) {
          if (isGenerating) {
            toast.info(t("chat.command_queue_blocked"));
            return;
          }
          // Execute full slash command instead of sending a message, clearing the input.
          // If the executor returns false or throws (e.g. busy), restore the original command text.
          const { command, argument } = parsedCommand;
          const originalText = value;
          onValueChange("");
          try {
            const accepted = await onSlashCommand(command.name, argument);
            if (accepted === false) onValueChange(originalText);
          } catch {
            onValueChange(originalText);
          }
          return;
        }
        setOriginalBeforeOptimize(null);
        await onSend();
        return;
      }

      if (canStop) {
        await onStop?.();
        return;
      }
    } catch (submitError) {
      const message = submitError instanceof Error ? submitError.message : t("chat.send_failed");
      setError(message);
    } finally {
      setSubmitting(false);
    }
  }, [actionDisabled, canSend, canStop, isGenerating, onSend, onSlashCommand, onStop, onValueChange, parsedCommand, t, value]);

  const handleOptimize = React.useCallback(async () => {
    const original = value.trim();
    if (!original || optimizing) return;
    setOptimizing(true);
    setOptimizeHint(null);
    // Show a "slow response" hint if still running after 8s; cleared in finally alongside the 60s timeout.
    const slowTimer = setTimeout(() => setOptimizeHint(t("optimize.slow_hint")), 8_000);
    try {
      const context = getOptimizeContext?.() ?? "";
      const res = await api.post<{ text: string }>(
        "prompt/optimize",
        // conversationId: backend falls back to this conversation's model if no optimizer model is set; omit on new chat.
        { text: value, context, ...(conversationId ? { conversationId } : {}) },
        { timeout: 60_000 },
      );
      const optimized = String(res.text ?? "").trim();
      if (!optimized) {
        toast.error(t("optimize.empty_result"));
        return;
      }
      onValueChange(optimized);
      setOriginalBeforeOptimize(original);
      toast.success(t("optimize.success"));
    } catch (err) {
      // Distinguish timeout (ky AbortError/TimeoutError) from other errors for clearer feedback.
      const isTimeout =
        err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
      toast.error(
        isTimeout
          ? t("optimize.timeout")
          : err instanceof Error
            ? err.message
            : t("optimize.failed"),
      );
    } finally {
      clearTimeout(slowTimer);
      setOptimizeHint(null);
      setOptimizing(false);
    }
  }, [value, optimizing, onValueChange, getOptimizeContext, conversationId]);

  const handleTextChange = React.useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      onValueChange(event.target.value);
      if (error) {
        setError(null);
      }
      // Hide Undo once the user starts editing (the saved original is no longer relevant).
      if (originalBeforeOptimize !== null) {
        setOriginalBeforeOptimize(null);
      }
    },
    [error, onValueChange, originalBeforeOptimize],
  );

  const handleQuickMessageSelect = React.useCallback(
    (content: string) => {
      if (!canUseQuickMessage || !content) {
        return;
      }

      const needLineBreak = value.length > 0 && !value.endsWith("\n");
      onValueChange(`${value}${needLineBreak ? "\n" : ""}${content}`);
      if (error) {
        setError(null);
      }
      textareaRef.current?.focus();
    },
    [canUseQuickMessage, error, onValueChange, value],
  );

  const stopAsr = React.useCallback(() => {
    asrSocketRef.current?.send(JSON.stringify({ type: "stop" }));
    asrSocketRef.current?.close(1000, "stop");
    asrSocketRef.current = null;
    releaseAsrResources();
    setAsrListening(false);
  }, [releaseAsrResources]);

  React.useEffect(() => () => stopAsr(), [stopAsr]);

  const toggleAsr = React.useCallback(async () => {
    if (!canUseAsr) return;
    if (asrListening) {
      stopAsr();
      return;
    }

    if (!settings?.selectedASRProviderId) {
      toast.error(t("asr.not_configured"));
      return;
    }

    try {
      const provider = settings.asrProviders?.find(
        (item) => item.id === settings.selectedASRProviderId,
      );
      if (!provider) {
        toast.error(t("asr.not_configured"));
        return;
      }
      const socket = new WebSocket(websocketApiUrl("asr/realtime"));
      socket.binaryType = "arraybuffer";
      asrSocketRef.current = socket;
      const targetSampleRate = Math.max(
        8000,
        Number(provider.sampleRate || (provider.type === "openai_realtime" ? 24000 : 16000)),
      );
      const baseText = value;
      let latestTranscript = "";
      const applyTranscript = (transcript: string) => {
        latestTranscript = transcript.trim();
        if (!latestTranscript) return;
        const prefix =
          baseText.trim().length > 0 && !baseText.endsWith("\n") ? `${baseText}\n` : baseText;
        onValueChange(`${prefix}${latestTranscript}`.trimStart());
        if (error) setError(null);
      };
      socket.onopen = async () => {
        socket.send(JSON.stringify({ type: "start", providerId: provider.id }));
        try {
          // Mic capture and PCM encoding use the shared implementation; push frames directly to this socket.
          const capture = await startMicCapture(targetSampleRate, (frame) => {
            if (socket.readyState === WebSocket.OPEN) socket.send(frame);
          });
          asrCaptureRef.current = capture;
        } catch (captureError) {
          const message =
            captureError instanceof Error && captureError.message === "mic_insecure_context"
              ? t("asr.insecure_context")
              : captureError instanceof Error
                ? captureError.message
                : t("asr.mic_denied");
          setError(message);
          toast.error(message);
          stopAsr();
        }
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        const payload = JSON.parse(event.data) as {
          type?: string;
          transcript?: string;
          error?: string;
        };
        if (payload.type === "transcript") applyTranscript(payload.transcript ?? "");
        if (payload.type === "error") {
          const message = payload.error || t("asr.failed");
          setError(message);
          toast.error(message);
          stopAsr();
        }
      };
      socket.onerror = () => {
        toast.error(t("asr.connect_failed"));
        stopAsr();
      };
      socket.onclose = () => {
        releaseAsrResources();
        asrSocketRef.current = null;
        setAsrListening(false);
      };
      setAsrListening(true);
    } catch (asrError) {
      const message =
        asrError instanceof Error && asrError.message === "mic_insecure_context"
          ? t("asr.insecure_context")
          : asrError instanceof Error
            ? asrError.message
            : t("asr.mic_denied");
      setError(message);
      toast.error(message);
      stopAsr();
    }
  }, [
    asrListening,
    canUseAsr,
    error,
    onValueChange,
    releaseAsrResources,
    settings,
    stopAsr,
    value,
  ]);

  const handleSuggestionSelect = React.useCallback(
    (suggestion: string) => {
      if (!canUseQuickMessage || !suggestion) {
        return;
      }

      onSuggestionClick?.(suggestion);
      if (error) {
        setError(null);
      }
      textareaRef.current?.focus();
    },
    [canUseQuickMessage, error, onSuggestionClick],
  );

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Slash suggestion menu consumes keys first (Up/Down/Tab/Enter/Esc; Enter completes, never sends).
      if (slash.handleMenuKeyDown(event)) return;

      // In edit mode, Esc cancels editing (after slash menu if open); ignored during IME composition.
      if (event.key === "Escape") {
        if (isEditing && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onCancelEdit?.();
        }
        return;
      }

      if (event.key !== "Enter") return;
      if (event.nativeEvent.isComposing) return;

      // Mirror logic:
      // sendOnEnter = true: Enter sends, Shift+Enter inserts newline
      // sendOnEnter = false: Shift+Enter sends, Enter inserts newline
      const shouldSend = sendOnEnter ? !event.shiftKey : event.shiftKey;
      if (!shouldSend) return; // always allow newline key combos even while parsing

      // Short-circuit send key combo while attachments are parsing and show a toast hint.
      if (hasParsingAttachments) {
        toast.info(t("chat.parsing_send_blocked"));
        return;
      }

      event.preventDefault();
      void handlePrimaryAction();
    },
    [handlePrimaryAction, hasParsingAttachments, isEditing, isGenerating, onCancelEdit, sendOnEnter, slash.handleMenuKeyDown, t],
  );

  const handleUploadInputChange = React.useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      // Capture currentTarget synchronously before await, then reset value so re-selecting the same file fires change.
      const input = event.currentTarget;
      const result = await uploadFilesToDraft(input.files, onAddParts);
      if (result.error) setError(result.error);
      input.value = "";
    },
    [onAddParts],
  );

  const handlePaste = React.useCallback(
    async (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!canUpload) return;

      // Auto-convert pasted long text into a file attachment (always on for PC, 5000-char threshold)
      {
        const text = event.clipboardData.getData("text/plain");
        if (text.length > PASTE_LONG_TEXT_THRESHOLD) {
          event.preventDefault();
          const file = new globalThis.File([text], "pasted_text.txt", {
            type: "text/plain",
          });
          toast.info(t("chat.long_text_as_file"));
          const result = await uploadFilesToDraft([file], onAddParts);
          if (result.error) setError(result.error);
          return;
        }
      }

      const files = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === "file")
        .map((item) => item.getAsFile())
        .filter((file): file is globalThis.File => file !== null);

      if (files.length === 0) {
        return;
      }

      event.preventDefault();
      const result = await uploadFilesToDraft(files, onAddParts);
      if (result.error) setError(result.error);
    },
    [canUpload, onAddParts, t],
  );

  const sendHint = sendOnEnter ? t("chat.send_hint_enter") : t("chat.send_hint_newline");
  const placeholder = ready ? t("chat.placeholder_ready") : t("chat.placeholder_not_ready");

  return (
    <div className={className}>
      <div className="mx-auto w-full max-w-3xl px-4 py-4">
        {/* Draggable top-edge handle to resize input height vertically (persisted across sessions/restarts). */}
        <div
          className="flex h-3 cursor-ns-resize touch-none items-center justify-center"
          onPointerDown={onResizePointerDown}
          onPointerMove={onResizePointerMove}
          onPointerUp={onResizePointerUp}
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("resize_handle")}
        >
          <div className="h-1 w-10 rounded-full bg-border/70 transition-colors hover:bg-primary/50" />
        </div>

        {/* Attached send-queue strip above the input card (inset with mx-2 and tucked under with -mb-3).
            Parent passes null when empty; the panel's own empty guard is a second defense. */}
        {queueSlot ? (
          <div className="mx-2 -mb-3 rounded-t-[var(--ds-chat-composer-radius)] bg-[var(--ds-queue-surface)] px-3 pb-4.5 pt-1.5">
            {queueSlot}
          </div>
        ) : null}

        {/* @container/composer: container query root so toolbar labels collapse based on card width
            (not viewport width) in split-pane layouts. */}
        <div className="chat-input-box @container/composer relative flex flex-col gap-2 rounded-[var(--ds-chat-composer-radius)] bg-[var(--ds-surface-input)] p-3">
          {/* Slash command suggestion popup anchored above the input card. */}
          {slash.menuOpen ? (
            <SlashCommandMenu
              id={SLASH_MENU_ID}
              commands={slash.matches}
              selectedIndex={slash.selectedIndex}
              query={slash.query}
              onHover={slash.setSelectedIndex}
              onPick={slash.pick}
            />
          ) : null}
          {/* Pending memory confirmation badge floating at top-right of the input card. */}
          <div className="absolute -top-4 right-2 z-10">
            <MemoryBadge />
          </div>

          <AgentPlanModeBanner conversationId={conversationId} />

          {isEditing ? (
            <div className="flex items-center justify-between rounded-xl border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
              <span className="text-primary">{t("chat.editing_tip")}</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={onCancelEdit}
                disabled={submitting || uploading}
              >
                {t("chat.cancel_edit")}
              </Button>
            </div>
          ) : null}

          {uploading ? (
            <div className="flex flex-wrap gap-2 px-2 pt-1">
              <div className="inline-flex items-center gap-1.5 rounded-full border bg-background/80 px-2 py-1 text-xs text-muted-foreground">
                <ProgressRing percent={uploadProgress} />
                <span>{t("chat.uploading_progress", { percent: uploadProgress ?? 0 })}</span>
              </div>
            </div>
          ) : null}

          {attachments.length > 0 ? (
            // Cap attachment chips to two scrollable rows so many/long filenames don't push textarea out of view.
            <div className="flex max-h-[68px] flex-wrap gap-2 overflow-y-auto px-2 pt-1">
              {attachments.map((part, index) => {
                const key = `${part.type}-${index}`;
                return (
                  <div
                    key={key}
                    className="group inline-flex max-w-[220px] items-center gap-1 rounded-full border bg-background/80 px-2 py-1 text-xs"
                  >
                    {part.type === "image" ? (
                      <img
                        alt="upload"
                        className="size-5 rounded object-cover"
                        src={resolveFileUrl(part.url)}
                      />
                    ) : (
                      partIcon(part)
                    )}
                    <span className="truncate">{partLabel(part, t)}</span>
                    <ExtractionBadge part={part} />
                    <button
                      className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                      onClick={async () => {
                        if (!ready || disabled || isGenerating || submitting) return;

                        const fileId = getPartFileId(part);
                        if (fileId != null && (shouldDeleteFileOnRemove?.(part) ?? true)) {
                          try {
                            await api.delete<{ status: string }>(`files/${fileId}`);
                          } catch (deleteError) {
                            const message =
                              deleteError instanceof Error
                                ? deleteError.message
                                : t("chat.delete_attachment_failed");
                            setError(message);
                            return;
                          }
                        }

                        await onRemovePart(index, part);
                      }}
                      type="button"
                    >
                      <X className="size-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div className="relative">
            {/* Command highlight mirror layer: makes textarea text transparent (keeping caret) on full command match
                and renders the command segment in --command blue with identical metrics. */}
            {commandPainted && parsedCommand ? (
              <CommandHighlightOverlay
                ref={commandOverlayRef}
                text={value}
                tokenLength={parsedCommand.tokenLength}
              />
            ) : null}
            <Textarea
              ref={textareaRef}
              value={value}
              onChange={handleTextChange}
              onKeyDown={handleKeyDown}
              onPaste={(event) => {
                void handlePaste(event);
              }}
              onScroll={(event) => {
                const overlay = commandOverlayRef.current;
                if (overlay) overlay.scrollTop = event.currentTarget.scrollTop;
              }}
              onCompositionStart={() => setImeComposing(true)}
              onCompositionEnd={() => setImeComposing(false)}
              placeholder={placeholder}
              disabled={!ready || disabled}
              aria-controls={slash.menuOpen ? SLASH_MENU_ID : undefined}
              aria-activedescendant={
                slash.menuOpen && slash.matches[slash.selectedIndex]
                  ? `${SLASH_MENU_ID}-option-${slash.matches[slash.selectedIndex].name}`
                  : undefined
              }
              className={cn(
                TEXTAREA_METRICS,
                "resize-none border-0 bg-transparent dark:bg-transparent shadow-none hover:shadow-none focus-visible:shadow-none focus-visible:ring-0",
                commandPainted && "text-transparent caret-[var(--ds-text-primary)]",
              )}
              rows={2}
              style={{ minHeight: `${inputMinHeight}px`, maxHeight: `${inputMaxHeight}px` }}
            />
          </div>
          {/* Allow both toolbar groups to shrink (min-w-0) so narrow split panes collapse text labels via
              @max-2xl/composer instead of overlapping. */}
          <div className="flex items-center justify-between gap-1">
            <div className="flex min-w-0 shrink items-center gap-1">
              <DropdownMenu open={uploadMenuOpen} onOpenChange={setUploadMenuOpen}>
                <input
                  ref={fileInputRef}
                  accept={DOCUMENT_UPLOAD_ACCEPT}
                  className="hidden"
                  multiple
                  onChange={handleUploadInputChange}
                  type="file"
                />
                <input
                  ref={imageInputRef}
                  accept={IMAGE_UPLOAD_ACCEPT}
                  className="hidden"
                  multiple
                  onChange={handleUploadInputChange}
                  type="file"
                />
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={!canUpload}
                    className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:text-foreground"
                  >
                    <Plus
                      className={cn("size-4 transition-transform", uploadMenuOpen && "rotate-45")}
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="min-w-36" side="top" align="start">
                  <DropdownMenuItem
                    onClick={() => {
                      imageInputRef.current?.click();
                    }}
                  >
                    <Image className="size-4" />
                    {t("chat.upload_image")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      fileInputRef.current?.click();
                    }}
                  >
                    <File className="size-4" />
                    {t("chat.upload_document")}
                  </DropdownMenuItem>
                  {onExportConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onExportConversation(false);
                      }}
                    >
                      <FileDown className="size-4" />
                      {t("chat.export_conversation")}
                    </DropdownMenuItem>
                  )}
                  {onExportConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onExportConversation(true);
                      }}
                    >
                      <FileDown className="size-4" />
                      {t("chat.export_conversation_with_reasoning")}
                    </DropdownMenuItem>
                  )}
                  {onCompressConversation && (
                    <DropdownMenuItem
                      onClick={() => {
                        onCompressConversation();
                      }}
                    >
                      <Scissors className="size-4" />
                      {t("compress_history")}
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
              <QuickMessageButton
                quickMessages={quickMessages}
                disabled={!canUseQuickMessage}
                onSelect={handleQuickMessageSelect}
              />
              {onToggleVoiceMode ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={onToggleVoiceMode}
                  className={cn(
                    "size-8 rounded-full toolbar-btn",
                    voiceModeActive
                      ? "bg-[var(--ds-brand-primary)]/15 text-[var(--ds-brand-primary)]"
                      : "text-[var(--ds-icon)] hover:text-foreground",
                  )}
                  title={t("voice.start")}
                  aria-pressed={voiceModeActive}
                >
                  <PhoneCall className="size-4" />
                </Button>
              ) : null}
              <AgentModePicker conversationId={conversationId} disabled={isGenerating || disabled} />
              <SearchPickerButton disabled={!canSwitchModel} />
              <ExtensionPickerButton disabled={!canSwitchModel} />
              <WorkspaceFilesButton />
              <WorkspacePermissionPicker />
            </div>
            <div className="relative flex min-w-0 shrink items-center gap-1">
              {/* Slow-optimization hint floating above the button group so it doesn't shift layout. */}
              {optimizeHint ? (
                <span className="animate-pulse absolute -top-8 right-0 z-10 whitespace-nowrap rounded-md border bg-popover px-2 py-1 text-mini text-muted-foreground shadow-sm">
                  {optimizeHint}
                </span>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={isEmpty || optimizing || isGenerating || disabled}
                onClick={() => {
                  void handleOptimize();
                }}
                className="size-8 rounded-full text-muted-foreground hover:text-foreground"
                title={t("optimize.title")}
              >
                {optimizing ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <Sparkles className="size-4" />
                )}
              </Button>
              {originalBeforeOptimize !== null ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  title={t("optimize.undo_title")}
                  onClick={() => {
                    onValueChange(originalBeforeOptimize);
                    setOriginalBeforeOptimize(null);
                  }}
                >
                  <Undo2 className="size-3.5" />
                  {t("optimize.undo")}
                </Button>
              ) : null}
              <ModelList disabled={!canSwitchModel} />
              {/* Unified voice/send/stop button: empty = mic, non-empty = send (or queue while generating),
                  recording = red waveform, generating + empty = red stop. */}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={
                  isGenerating || !isEmpty ? actionDisabled : !canUseAsr && !asrListening
                }
                title={
                  isGenerating
                    ? isEmpty
                      ? t("chat.stop_generating")
                      : t("chat.queue_send")
                    : asrListening
                      ? t("asr.stop")
                      : isEmpty
                        ? t("asr.start")
                        : hasParsingAttachments
                          ? t("chat.parsing_send_blocked")
                          : undefined
                }
                onClick={() => {
                  if (isGenerating || !isEmpty) void handlePrimaryAction();
                  else toggleAsr();
                }}
                className={cn(
                  "cpd-action-btn size-8 rounded-full",
                  isGenerating && isEmpty
                    ? "cpd-action-btn--send !bg-destructive !text-white"
                    : asrListening
                      ? "cpd-action-btn--recording"
                      : isEmpty
                        ? "cpd-action-btn--idle toolbar-btn text-[var(--ds-icon)] hover:text-foreground"
                        : "cpd-action-btn--send",
                )}
              >
                {submitting || uploading ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : isGenerating && isEmpty ? (
                  <span className="cpd-icon-enter" key="stop">
                    <Square className="size-4" />
                  </span>
                ) : asrListening ? (
                  <span className="cpd-voice-bars" key="bars">
                    <span />
                    <span />
                    <span />
                  </span>
                ) : isEmpty ? (
                  <span className="cpd-icon-enter" key="mic">
                    <Mic className="size-4" />
                  </span>
                ) : (
                  <span className="cpd-icon-enter" key="send">
                    <ArrowUp className="size-4" />
                  </span>
                )}
              </Button>
            </div>
          </div>
        </div>
        {/* Suggested follow-up chips below the input card */}
        {suggestions.length > 0 ? (
          <div className="flex gap-1.5 overflow-x-auto px-1 pt-2">
            {suggestions.map((suggestion, index) => (
              <button
                key={`${suggestion}-${index}`}
                type="button"
                disabled={!canUseQuickMessage}
                className="inline-flex h-6 shrink-0 items-center rounded-full bg-[var(--ds-pill-bg)] px-2.5 text-xs font-medium text-[var(--ds-brand-primary)] transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => {
                  handleSuggestionSelect(suggestion);
                }}
              >
                {suggestion}
              </button>
            ))}
          </div>
        ) : null}
        <p className="mt-2 text-center text-xs text-muted-foreground">{sendHint}</p>
        {error ? <p className="mt-1 text-center text-xs text-destructive">{error}</p> : null}
      </div>
    </div>
  );
}

export const ChatInput = React.memo(ChatInputInner);
ChatInput.displayName = "ChatInput";

type QuickMessageOption = {
  title: string;
  content: string;
};

interface QuickMessageButtonProps {
  quickMessages: QuickMessageOption[];
  disabled?: boolean;
  onSelect: (content: string) => void;
}

function QuickMessageButton({
  quickMessages,
  disabled = false,
  onSelect,
}: QuickMessageButtonProps) {
  if (quickMessages.length === 0) {
    return null;
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          className="toolbar-btn size-8 rounded-full text-[var(--ds-icon)] hover:text-foreground"
        >
          <Zap className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72" side="top" align="start">
        {quickMessages.map((quickMessage, index) => {
          const key = `${quickMessage.title}-${index}`;
          return (
            <DropdownMenuItem
              key={key}
              className="items-start"
              onClick={() => {
                onSelect(quickMessage.content);
              }}
            >
              <div className="min-w-0">
                <div className="truncate text-sm font-medium">{quickMessage.title}</div>
                <div className="text-muted-foreground mt-0.5 line-clamp-2 text-xs">
                  {quickMessage.content}
                </div>
              </div>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
