import * as React from "react";

import { useNavigate, useParams, useSearchParams } from "react-router";

import {
  ConversationQuickJump,
  getConversationMessageAnchorId,
  type ConversationQuickJumpItem,
} from "~/components/conversation-quick-jump";
import { ConversationSidebar } from "~/components/conversation-sidebar";
import { ConversationEmptyState } from "~/components/extended/conversation";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import { ChatInput } from "~/components/input/chat-input";
import { VoiceModeBanner } from "~/components/input/voice-mode-banner";
import { useVoiceModeState, voiceMode } from "~/lib/voice/voice-mode";
import { MessageQueuePanel } from "~/components/input/message-queue-panel";
import { GlobalDropZone } from "~/components/global-drop-zone";
import { ChatMessage } from "~/components/message/chat-message";
import { CompactionDivider } from "~/components/message/compaction-divider";
import { ShareExportDialog } from "~/components/message/share-export-dialog";
import { RenameConversationDialog } from "~/components/rename-conversation-dialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Drawer, DrawerContent } from "~/components/ui/drawer";
import { Input } from "~/components/ui/input";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "~/components/ui/resizable";
import { TypingIndicator } from "~/components/ui/typing-indicator";
import { Textarea } from "~/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SidebarInset, SidebarProvider, SidebarTrigger, useSidebar } from "~/components/ui/sidebar";
import { useIsMobile } from "~/hooks/use-mobile";
import { useAvailableCommands } from "~/hooks/use-available-commands";
import { useConversationList } from "~/hooks/use-conversation-list";
import { onHotkeyAction, type HotkeyBusAction } from "~/lib/hotkey-events";
import { useCurrentAssistant } from "~/hooks/use-current-assistant";
import type { SlashCommandDto } from "~/lib/slash-commands";
import {
  convertConversationToMarkdown,
  safeMarkdownFilename,
} from "~/lib/export-markdown";
import { exportTextFile } from "~/lib/export-file";
import { refreshSettingsStore } from "~/lib/settings-sync";
import { cn } from "~/lib/utils";
import { isCompactionBoundaryMessage } from "~/lib/compaction";
import api, { ApiError } from "~/services/api";
import { useChatInputStore } from "~/stores";
import {
  evictConversations,
  useConversationEngineStatus,
  useConversationEntry,
  useConversationStore,
} from "~/stores/conversation-store";
import {
  ensureFullConversationDetail,
  loadOlderConversationNodes,
  refreshConversation,
  setConversationStreamAttention,
  useConversationSubscription,
} from "~/stores/conversation-stream";
import { WorkbenchHost } from "~/components/workbench/workbench-host";
import { ContainerPlusMenu } from "~/components/workspace/container-plus-menu";
import { ContainerTabBar } from "~/components/workspace/container-tab-bar";
import { SidebarBrandRow } from "~/components/sidebar-brand";
import { WindowControlsBar, windowDragRegionProps } from "~/components/window-controls";
import { ConversationTabStrip } from "~/components/workspace/conversation-tab-strip";
import { EngineStatusBar } from "~/components/workspace/engine-status-bar";
import { PaneContainerProvider } from "~/components/workspace/pane-container-context";
import { WorkspaceEmptyState } from "~/components/workspace/workspace-empty-state";
import { useCompressStore, useConversationCompressing } from "~/stores/compress-store";
import {
  useConversationEditingSession,
  useEditingStore,
  type EditingSession,
} from "~/stores/editing-store";
import { useWorkspaceStore } from "~/stores/workspace-store";
import {
  CHAT_CONTAINER,
  MAX_PANES,
  flattenColumns,
  groupSiblingOf,
  type ContainerKey,
  type PaneColumn,
  useContainerTabsStore,
} from "~/stores/container-tabs-store";
import { useTabDragStore } from "~/stores/tab-drag-store";
import {
  useWorkbench,
  useWorkbenchController,
  WorkbenchProvider,
} from "~/components/workbench/workbench-context";
import {
  type ConversationListDto,
  type MessageNodeDto,
  type MessageDto,
  type ProviderModel,
  type Settings,
  type UIMessagePart,
} from "~/types";
import {
  ArrowDown,
  Check,
  ListChecks,
  Loader2,
  MessageSquare,
  Pencil,
  X,
} from "lucide-react";
import { EmptyGreeting } from "~/components/empty-greeting";
import type { GroupImperativeHandle, PanelImperativeHandle } from "react-resizable-panels";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { v4 as uuidv4 } from "uuid";
import i18n from "~/i18n";
import { TtsPlayBar } from "~/components/tts-play-bar";

interface SelectedNodeMessage {
  node: MessageNodeDto;
  message: MessageNodeDto["messages"][number];
}

function ConversationSystemPromptButton({
  value,
  onSave,
}: {
  value: string | null | undefined;
  onSave: (value: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const [draft, setDraft] = React.useState(value ?? "");
  const [saving, setSaving] = React.useState(false);
  const hasCustomPrompt = Boolean(value?.trim());
  const { t } = useTranslation("page");

  React.useEffect(() => {
    setDraft(value ?? "");
  }, [value]);

  const save = async (nextValue: string) => {
    setSaving(true);
    try {
      await onSave(nextValue);
      setExpanded(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex w-full flex-col items-center px-4 py-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-8 gap-1.5 text-xs"
        onClick={() => setExpanded((current) => !current)}
      >
        <Pencil className="size-3.5" />
        <span>
          {hasCustomPrompt
            ? t("conversations.custom_prompt.button_active")
            : t("conversations.custom_prompt.button")}
        </span>
      </Button>
      {expanded ? (
        <div className="mt-2 w-full max-w-3xl space-y-2">
          <Textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="min-h-28 resize-y"
            placeholder={t("conversations.custom_prompt.placeholder")}
          />
          <div className="flex justify-end gap-2">
            {hasCustomPrompt ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => void save("")}
              >
                {t("conversations.custom_prompt.clear")}
              </Button>
            ) : null}
            <Button type="button" size="sm" disabled={saving} onClick={() => void save(draft)}>
              {saving ? <Loader2 className="size-4 animate-spin" /> : null}
              {t("conversations.custom_prompt.save")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

const EDIT_DRAFT_ATTACHMENT_MARK = "__from_message_attachment";
const EDIT_DRAFT_SOURCE_INDEX = "__from_message_source_index";
const EMPTY_INPUT_ATTACHMENTS: UIMessagePart[] = [];
const EMPTY_SUGGESTIONS: string[] = [];
// Virtuoso `components` must have a stable reference: inline objects create new component types
// on every render, causing Header/Footer remounts -> resize -> rangeChanged -> setState loops
// that hit React #185 max update depth.
const VirtuosoListPadding = () => <div className="h-4" />;
const VIRTUOSO_COMPONENTS = { Header: VirtuosoListPadding, Footer: VirtuosoListPadding };
const COMPRESS_TOKEN_OPTIONS = [500, 1000, 2000, 4000];
// Workbench panel width (% of horizontal group). react-resizable-panels v4 treats numbers
// as pixels, so percentages must be strings (e.g. "36%").
const WORKBENCH_DEFAULT_WIDTH_PCT = 36;
const WORKBENCH_MIN_WIDTH_PCT = 20;
const COMPRESS_KEEP_OPTIONS = [0, 16, 32, 64];
const TRANSLATION_LANGUAGES = [
  { value: "zh-CN" },
  { value: "zh-TW" },
  { value: "en-US" },
  { value: "ja-JP" },
  { value: "ko-KR" },
  { value: "fr-FR" },
  { value: "de-DE" },
  { value: "es-ES" },
];

interface EditDraft {
  text: string;
  attachments: UIMessagePart[];
  sourceParts: UIMessagePart[];
  textPartIndex: number | null;
}

// Show an expand button in the top row when the sidebar is collapsed or on mobile;
// normally the collapse button lives in the sidebar header.
function CollapsedSidebarTrigger() {
  const { isMobile, state } = useSidebar();
  if (!isMobile && state !== "collapsed") return null;
  return <SidebarTrigger className="pointer-events-auto relative z-50 mb-1" />;
}

function createHomeDraftId() {
  return `home-${uuidv4()}`;
}

function truncatePreviewText(value: string, maxLength = 48): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength)}...`;
}

function getQuickJumpPreview(
  message: MessageDto,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const textPreview = message.parts
    .filter((part): part is Extract<UIMessagePart, { type: "text" }> => part.type === "text")
    .map((part) => part.text.trim())
    .find((text) => text.length > 0);

  if (textPreview) {
    return truncatePreviewText(textPreview.replace(/\s+/g, " "));
  }

  const fallbackPart = message.parts.find(Boolean);
  if (!fallbackPart) return t("conversations.preview.empty_message");

  switch (fallbackPart.type) {
    case "image":
      return t("conversations.preview.image");
    case "video":
      return t("conversations.preview.video");
    case "audio":
      return t("conversations.preview.audio");
    case "document":
      return fallbackPart.fileName.trim().length > 0
        ? t("conversations.preview.document_with_name", {
            name: truncatePreviewText(fallbackPart.fileName.trim(), 32),
          })
        : t("conversations.preview.document");
    case "reasoning":
      return fallbackPart.reasoning.trim().length > 0
        ? truncatePreviewText(fallbackPart.reasoning.trim().replace(/\s+/g, " "))
        : t("conversations.preview.thinking");
    case "tool":
      return fallbackPart.toolName.trim().length > 0
        ? t("conversations.preview.tool_with_name", {
            name: truncatePreviewText(fallbackPart.toolName.trim(), 32),
          })
        : t("conversations.preview.tool_call");
    case "loading":
      return t("conversations.preview.thinking");
    case "text":
      return t("conversations.preview.empty_message");
  }
}

function isAttachmentPart(
  part: UIMessagePart,
): part is Extract<UIMessagePart, { type: "image" | "video" | "audio" | "document" }> {
  return (
    part.type === "image" ||
    part.type === "video" ||
    part.type === "audio" ||
    part.type === "document"
  );
}

function getLastTextPartIndex(parts: UIMessagePart[]): number | null {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    if (parts[index]?.type === "text") {
      return index;
    }
  }

  return null;
}

function getDraftSourceIndex(part: UIMessagePart): number | null {
  const value = part.metadata?.[EDIT_DRAFT_SOURCE_INDEX];
  return typeof value === "number" ? value : null;
}

function toEditDraft(message: MessageDto): EditDraft | null {
  const textPartIndex = getLastTextPartIndex(message.parts);
  const text =
    textPartIndex !== null && message.parts[textPartIndex]?.type === "text"
      ? message.parts[textPartIndex].text
      : "";

  const attachments = message.parts.flatMap((part, index) => {
    if (!isAttachmentPart(part)) return [];

    return [
      {
        ...part,
        metadata: {
          ...part.metadata,
          [EDIT_DRAFT_ATTACHMENT_MARK]: true,
          [EDIT_DRAFT_SOURCE_INDEX]: index,
        },
      },
    ];
  });

  if (text.trim().length === 0 && attachments.length === 0) {
    return null;
  }

  return {
    text,
    attachments,
    sourceParts: message.parts,
    textPartIndex,
  };
}

function shouldDeleteAttachmentFileOnRemove(part: UIMessagePart): boolean {
  if (!part.metadata) return true;

  return part.metadata[EDIT_DRAFT_ATTACHMENT_MARK] !== true;
}

function stripEditDraftMetadata(parts: UIMessagePart[]): UIMessagePart[] {
  return parts.map((part) => {
    if (!part.metadata) {
      return part;
    }

    const hasEditMark =
      EDIT_DRAFT_ATTACHMENT_MARK in part.metadata || EDIT_DRAFT_SOURCE_INDEX in part.metadata;
    if (!hasEditMark) {
      return part;
    }

    const nextMetadata = { ...part.metadata };
    delete nextMetadata[EDIT_DRAFT_ATTACHMENT_MARK];
    delete nextMetadata[EDIT_DRAFT_SOURCE_INDEX];

    return {
      ...part,
      metadata: Object.keys(nextMetadata).length > 0 ? nextMetadata : undefined,
    };
  });
}

function buildEditedParts(session: EditingSession, draftParts: UIMessagePart[]): UIMessagePart[] {
  const textPart = draftParts.find(
    (part): part is Extract<UIMessagePart, { type: "text" }> => part.type === "text",
  );
  const editedText = textPart?.text ?? "";

  const retainedAttachmentIndexes = new Set<number>();
  const appendedAttachments: UIMessagePart[] = [];

  draftParts.forEach((part) => {
    if (!isAttachmentPart(part)) return;

    if (part.metadata?.[EDIT_DRAFT_ATTACHMENT_MARK] === true) {
      const sourceIndex = getDraftSourceIndex(part);
      if (sourceIndex !== null) {
        retainedAttachmentIndexes.add(sourceIndex);
      }
      return;
    }

    appendedAttachments.push(part);
  });

  const preservedParts: UIMessagePart[] = [];

  session.sourceParts.forEach((part, index) => {
    if (session.textPartIndex !== null && index === session.textPartIndex && part.type === "text") {
      preservedParts.push({ ...part, text: editedText });
      return;
    }

    if (isAttachmentPart(part)) {
      if (retainedAttachmentIndexes.has(index)) {
        preservedParts.push(part);
      }
      return;
    }

    preservedParts.push(part);
  });

  if (session.textPartIndex === null && textPart && textPart.text.trim().length > 0) {
    return [textPart, ...preservedParts, ...appendedAttachments];
  }

  return [...preservedParts, ...appendedAttachments];
}

function useDraftInputController({
  container,
  activeId,
  isHomeRoute,
  homeDraftId,
  setHomeDraftId,
  setActiveId,
  navigate,
  refreshList,
}: {
  /** Container owning this column; determines workspaceId for new conversations instead of global active container. */
  container: ContainerKey;
  activeId: string | null;
  isHomeRoute: boolean;
  homeDraftId: string;
  setHomeDraftId: React.Dispatch<React.SetStateAction<string>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  navigate: ReturnType<typeof useNavigate>;
  refreshList: () => void;
}) {
  const draftKey = activeId ?? (isHomeRoute ? homeDraftId : null);
  // Intentionally avoid subscribing to drafts[draftKey] here so typing doesn't re-render
  // the entire pane. Draft subscription is isolated inside ChatInputArea.
  const setDraftText = useChatInputStore((state) => state.setText);
  const addDraftParts = useChatInputStore((state) => state.addParts);
  const getSubmitParts = useChatInputStore((state) => state.getSubmitParts);
  const clearDraft = useChatInputStore((state) => state.clearDraft);

  const handleSubmit = React.useCallback(async () => {
    if (!draftKey) return;

    const parts = getSubmitParts(draftKey);
    if (parts.length === 0) return;

    if (activeId) {
      // Single StartOrSteer endpoint: server decides whether to start or queue/steer
      // instead of relying on potentially lagging SSE isGenerating state.
      await api.post<{ status: string }>(`conversations/${activeId}/messages`, { parts });
      clearDraft(draftKey);
      return;
    }

    const conversationId = uuidv4();
    setHomeDraftId(createHomeDraftId());

    // Send the message BEFORE setting activeId so the detail fetcher doesn't race
    // (`POST /messages` calls ensureConversation on the server; only then does the
    // subsequent `GET /api/conversations/{id}` succeed).
    // New conversations belong to the originating column's container (passing workspaceId
    // when in a workspace container) rather than the global active container.
    await api.post<{ status: string }>(
      `conversations/${conversationId}/messages`,
      container !== CHAT_CONTAINER ? { parts, workspaceId: container } : { parts },
    );
    clearDraft(draftKey);
    useContainerTabsStore.getState().openConversation(container, conversationId);

    setActiveId(conversationId);
    navigate(`/c/${conversationId}`);
    refreshList();
  }, [
    activeId,
    clearDraft,
    container,
    draftKey,
    getSubmitParts,
    navigate,
    refreshList,
    setActiveId,
    setHomeDraftId,
  ]);

  const replaceDraft = React.useCallback(
    (text: string, parts: UIMessagePart[]) => {
      if (!draftKey) return;
      clearDraft(draftKey);
      setDraftText(draftKey, text);
      addDraftParts(draftKey, parts);
    },
    [addDraftParts, clearDraft, draftKey, setDraftText],
  );

  const clearCurrentDraft = React.useCallback(() => {
    if (!draftKey) return;
    clearDraft(draftKey);
  }, [clearDraft, draftKey]);

  const getCurrentSubmitParts = React.useCallback(() => {
    if (!draftKey) return [];
    return getSubmitParts(draftKey);
  }, [draftKey, getSubmitParts]);

  return {
    draftKey,
    setDraftText,
    handleSubmit,
    replaceDraft,
    clearCurrentDraft,
    getCurrentSubmitParts,
  };
}

// Input render boundary: isolates draft subscription so typing only re-renders this component.
// Wrapped in React.memo with stable parent props to skip unrelated parent re-renders.
interface ChatInputAreaProps {
  draftKey: string | null;
  isGenerating: boolean;
  disabled: boolean;
  isEditing: boolean;
  suggestions: string[];
  onSuggestionClick: (suggestion: string) => void;
  onCancelEdit?: () => void;
  shouldDeleteFileOnRemove?: (part: UIMessagePart) => boolean;
  onSend: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onExportConversation?: (includeReasoning: boolean) => void;
  onCompressConversation?: () => void;
  /** Voice mode toggle (passed only when the selected ASR service supports server-VAD). */
  onToggleVoiceMode?: () => void;
  voiceModeActive?: boolean;
  slashCommands?: SlashCommandDto[];
  onSlashCommand?: (name: string, argument: string) => Promise<boolean | void> | boolean | void;
  getOptimizeContext?: () => string;
  /** Current conversation id used as fallback model when no prompt optimizer model is configured. */
  conversationId?: string | null;
  /** Queue preview slot rendered at the top of the input card. */
  queueSlot?: React.ReactNode;
}

const ChatInputArea = React.memo(function ChatInputArea({
  draftKey,
  isGenerating,
  disabled,
  isEditing,
  suggestions,
  onSuggestionClick,
  onCancelEdit,
  shouldDeleteFileOnRemove,
  onSend,
  onStop,
  onExportConversation,
  onCompressConversation,
  onToggleVoiceMode,
  voiceModeActive,
  slashCommands,
  onSlashCommand,
  getOptimizeContext,
  conversationId,
  queueSlot,
}: ChatInputAreaProps) {
  const setText = useChatInputStore((state) => state.setText);
  const addParts = useChatInputStore((state) => state.addParts);
  const removePartAt = useChatInputStore((state) => state.removePartAt);
  const draft = useChatInputStore(
    React.useCallback((state) => (draftKey ? state.drafts[draftKey] : undefined), [draftKey]),
  );
  const inputText = draft?.text ?? "";
  const inputAttachments = draft?.parts ?? EMPTY_INPUT_ATTACHMENTS;

  const handleValueChange = React.useCallback(
    (text: string) => {
      if (!draftKey) return;
      setText(draftKey, text);
    },
    [draftKey, setText],
  );
  const handleAddParts = React.useCallback(
    (parts: UIMessagePart[]) => {
      if (!draftKey || parts.length === 0) return;
      addParts(draftKey, parts);
    },
    [addParts, draftKey],
  );
  const handleRemovePart = React.useCallback(
    (index: number) => {
      if (!draftKey) return;
      removePartAt(draftKey, index);
    },
    [draftKey, removePartAt],
  );

  return (
    <ChatInput
      value={inputText}
      attachments={inputAttachments}
      ready={draftKey !== null}
      isGenerating={isGenerating}
      disabled={disabled}
      isEditing={isEditing}
      onValueChange={handleValueChange}
      onAddParts={handleAddParts}
      suggestions={suggestions}
      onSuggestionClick={onSuggestionClick}
      onCancelEdit={onCancelEdit}
      shouldDeleteFileOnRemove={shouldDeleteFileOnRemove}
      onRemovePart={handleRemovePart}
      onSend={onSend}
      onStop={onStop}
      onExportConversation={onExportConversation}
      onCompressConversation={onCompressConversation}
      onToggleVoiceMode={onToggleVoiceMode}
      voiceModeActive={voiceModeActive}
      slashCommands={slashCommands}
      onSlashCommand={onSlashCommand}
      getOptimizeContext={getOptimizeContext}
      conversationId={conversationId}
      queueSlot={queueSlot}
    />
  );
});

interface QuickJumpRangeHandle {
  setRange: (start: number, end: number) => void;
}

// Isolates scroll-range state for the quick-jump overlay: Virtuoso's high-frequency rangeChanged
// updates this component via imperative ref without re-rendering ConversationTimeline,
// preventing React #185 feedback loops.
const QuickJumpOverlay = React.forwardRef<
  QuickJumpRangeHandle,
  {
    seedKey: string;
    initialIndex: number;
    itemCount: number;
    isAtBottom: boolean;
    isAtTop: boolean;
    items: ConversationQuickJumpItem[];
    onItemClick: (index: number) => void;
  }
>(function QuickJumpOverlay(
  { seedKey, initialIndex, itemCount, isAtBottom, isAtTop, items, onItemClick },
  ref,
) {
  const [range, setRange] = React.useState({ start: initialIndex, end: initialIndex });
  // Seed range state during render on conversation switch / late detail load
  // so the indicator doesn't flash turn 1 before rangeChanged fires.
  const seedRef = React.useRef<string | null>(null);
  if (seedRef.current !== seedKey) {
    seedRef.current = seedKey;
    setRange({ start: initialIndex, end: initialIndex });
  }
  React.useImperativeHandle(
    ref,
    () => ({
      setRange: (start, end) =>
        setRange((prev) => (prev.start === start && prev.end === end ? prev : { start, end })),
    }),
    [],
  );
  const activeIndex = isAtBottom
    ? itemCount - 1
    : isAtTop
      ? 0
      : Math.round((range.start + range.end) / 2);
  return (
    <ConversationQuickJump items={items} activeIndex={activeIndex} onItemClick={onItemClick} />
  );
});

const ConversationTimeline = React.memo(
  ({
    activeId,
    isHomeRoute,
    settings,
    contentClassName,
    onEdit,
    onDelete,
    onFork,
    onRegenerate,
    onSelectBranch,
    onTranslate,
    onToolApproval,
  }: {
    activeId: string | null;
    isHomeRoute: boolean;
    settings: Settings | null;
    contentClassName?: string;
    onEdit: (message: MessageDto) => void | Promise<void>;
    onDelete: (messageId: string) => Promise<void>;
    onFork: (messageId: string) => Promise<void>;
    onRegenerate: (messageId: string) => Promise<void>;
    onSelectBranch: (nodeId: string, selectIndex: number) => Promise<void>;
    onTranslate: (messageId: string) => Promise<void>;
    onToolApproval: (
      toolCallId: string,
      approved: boolean,
      reason: string,
      answer?: string,
    ) => Promise<void>;
  }) => {
    const { t } = useTranslation("page");
    // Colocated detail subscription: streaming deltas only re-render this subtree,
    // not the sidebar/header/input. Cache hits render full content on the first frame.
    const entry = useConversationEntry(activeId);
    const detail = entry?.detail ?? null;
    // Windowed snapshot: detail.messages is the loaded suffix [nodesOffset, total).
    // Virtuoso uses firstItemIndex=nodesOffset for prepend anchoring; translate global indices
    // back to local indices in itemContent/rangeChanged.
    const nodesOffset = detail?.nodesOffset ?? 0;
    // react-virtuoso does not support increasing firstItemIndex in place (corrupts size tree).
    // Force a remount via epoch key if the window legitimately shrinks.
    const offsetEpochRef = React.useRef({ activeId: null as string | null, offset: 0, epoch: 0 });
    if (offsetEpochRef.current.activeId !== activeId) {
      offsetEpochRef.current = { activeId, offset: nodesOffset, epoch: 0 };
    } else if (nodesOffset > offsetEpochRef.current.offset) {
      offsetEpochRef.current.epoch += 1;
      offsetEpochRef.current.offset = nodesOffset;
    } else if (nodesOffset < offsetEpochRef.current.offset) {
      offsetEpochRef.current.offset = nodesOffset; // Prepending older items is supported; track offset
    }
    const listRemountEpoch = offsetEpochRef.current.epoch;
    // Skip loading state on cache hit even before subscription connects; reconcile silently
    const detailLoading = (entry?.subscribing ?? false) && detail === null;
    const detailError = entry?.error ?? null;
    const isGenerating = detail?.isGenerating ?? false;
    // Local subscription for pending approval state: keeps pending tool card timers live
    // while waiting for user input, while dead pending cards from restarts stop ticking.
    const awaitingApproval = useConversationEngineStatus(activeId)?.phase === "awaiting_approval";
    const conversationTitle = detail?.title ?? "";
    const conversationAssistantId = detail?.assistantId ?? null;
    const selectedNodeMessages = React.useMemo<SelectedNodeMessage[]>(() => {
      if (!detail) return [];
      return detail.messages.map((node) => ({
        node,
        message: node.messages[node.selectIndex] ?? node.messages[0],
      }));
    }, [detail]);
    const canQuickJump =
      Boolean(activeId) && !detailLoading && !detailError && selectedNodeMessages.length > 1;
    const assistant = React.useMemo(() => {
      if (!settings) return null;
      return (
        settings.assistants.find((item) => item.id === conversationAssistantId) ??
        settings.assistants[0] ??
        null
      );
    }, [conversationAssistantId, settings]);
    const modelById = React.useMemo(() => {
      const map = new Map<string, ProviderModel>();
      if (!settings) return map;

      for (const provider of settings.providers) {
        for (const model of provider.models) {
          if (!map.has(model.id)) {
            map.set(model.id, model);
          }
        }
      }

      return map;
    }, [settings]);
    const fallbackModel = React.useMemo(() => {
      if (!settings) return null;
      const fallbackId = assistant?.chatModelId ?? settings.chatModelId;
      return (
        modelById.get(fallbackId) ??
        settings.providers.flatMap((provider) => provider.models)[0] ??
        null
      );
    }, [assistant?.chatModelId, modelById, settings]);

    // Only animate messages arriving after entering/switching to a conversation.
    // Historical messages skip entrance animations to keep initial mount fast.
    const knownIdsRef = React.useRef<{ activeId: string | null; ids: Set<string> } | null>(null);
    if (
      knownIdsRef.current === null ||
      knownIdsRef.current.activeId !== activeId ||
      (knownIdsRef.current.ids.size === 0 && selectedNodeMessages.length > 0)
    ) {
      knownIdsRef.current = {
        activeId,
        ids: new Set(selectedNodeMessages.map((item) => item.message.id)),
      };
    }
    const knownMessageIds = knownIdsRef.current.ids;

    // Prepended older nodes (offset decreased) are not new messages; add their ids to knownIdsRef.
    const prevOffsetRef = React.useRef<{ activeId: string | null; offset: number }>({
      activeId,
      offset: nodesOffset,
    });
    if (prevOffsetRef.current.activeId !== activeId) {
      prevOffsetRef.current = { activeId, offset: nodesOffset };
    } else if (nodesOffset !== prevOffsetRef.current.offset) {
      if (nodesOffset < prevOffsetRef.current.offset) {
        const prepended = prevOffsetRef.current.offset - nodesOffset;
        for (const item of selectedNodeMessages.slice(0, prepended)) {
          knownIdsRef.current.ids.add(item.message.id);
        }
      }
      prevOffsetRef.current = { activeId, offset: nodesOffset };
    }

    const virtuosoRef = React.useRef<VirtuosoHandle>(null);
    // Used by scroll-to-bottom to choose instant jump for long distances (smooth scroll stalls
    // across unmeasured tall items) vs smooth animation for short distances.
    const scrollerElRef = React.useRef<HTMLElement | Window | null>(null);
    // Load older nodes when reaching the top of loaded items (dedup handled in store)
    const handleStartReached = React.useCallback(() => {
      if (activeId) void loadOlderConversationNodes(activeId);
    }, [activeId]);
    const [isAtBottom, setIsAtBottom] = React.useState(true);
    // Self-heal bottom ghost whitespace when an already-bottomed item shrinks (e.g. collapsed
    // reasoning block): re-pin to bottom on rAF so Virtuoso clamps total height.
    const isAtBottomRef = React.useRef(true);
    const totalListHeightRef = React.useRef(0);
    React.useEffect(() => {
      // Reset tracked height on conversation switch since Virtuoso remounts
      totalListHeightRef.current = 0;
    }, [activeId]);
    const handleAtBottomStateChange = React.useCallback((atBottom: boolean) => {
      isAtBottomRef.current = atBottom;
      setIsAtBottom(atBottom);
    }, []);
    // Streaming attention tracking: flush per-frame when pinned to bottom, batch 250ms
    // when scrolled away (see conversation-stream.ts).
    React.useEffect(() => {
      if (!activeId || !isAtBottom) return;
      setConversationStreamAttention(activeId);
      return () => setConversationStreamAttention(null);
    }, [activeId, isAtBottom]);
    const handleTotalListHeightChanged = React.useCallback((height: number) => {
      const previous = totalListHeightRef.current;
      totalListHeightRef.current = height;
      if (previous === 0 || height >= previous || !isAtBottomRef.current) return;
      requestAnimationFrame(() => {
        if (!isAtBottomRef.current) return;
        virtuosoRef.current?.scrollToIndex({ index: "LAST", align: "end", behavior: "auto" });
      });
    }, []);
    // Two-stage viewport overscan: render with overscan=0 on first frame for fast open,
    // then expand to 800px during idle time for smooth scrolling. Resets on conversation switch.
    const [overscanExpanded, setOverscanExpanded] = React.useState(false);
    React.useEffect(() => {
      setOverscanExpanded(false);
    }, [activeId]);
    const hasRenderedContent = !detailLoading && !detailError && selectedNodeMessages.length > 0;
    React.useEffect(() => {
      if (overscanExpanded || !hasRenderedContent) return;
      const expand = () => setOverscanExpanded(true);
      if (typeof window.requestIdleCallback === "function") {
        const handle = window.requestIdleCallback(expand, { timeout: 1500 });
        return () => window.cancelIdleCallback(handle);
      }
      const timer = window.setTimeout(expand, 300);
      return () => window.clearTimeout(timer);
    }, [overscanExpanded, hasRenderedContent]);
    const [isAtTop, setIsAtTop] = React.useState(false);
    const quickJumpRangeRef = React.useRef<QuickJumpRangeHandle | null>(null);
    const didInitialScrollRef = React.useRef<string | null>(null);
    const ensureFullForFocusRef = React.useRef<string | null>(null);

    // Delay showing scroll-to-bottom button by 150ms to avoid a 1-frame flash during Virtuoso mount.
    const [showJumpToBottom, setShowJumpToBottom] = React.useState(false);
    React.useEffect(() => {
      if (isAtBottom) {
        setShowJumpToBottom(false);
        return;
      }
      const timer = window.setTimeout(() => setShowJumpToBottom(true), 150);
      return () => window.clearTimeout(timer);
    }, [isAtBottom]);

    // In-conversation share: selects the clicked message and all preceding ones, then opens
    // export format chooser (Markdown / Image). Cleared on conversation switch.
    const [shareSelecting, setShareSelecting] = React.useState(false);
    const [shareSelectedIds, setShareSelectedIds] = React.useState<Set<string>>(() => new Set());
    const [shareDialogOpen, setShareDialogOpen] = React.useState(false);

    const handleShare = React.useCallback(
      async (messageId: string) => {
        // Load full history first when windowed; abort share mode if full fetch fails.
        let source = selectedNodeMessages;
        if (activeId && nodesOffset > 0) {
          const full = await ensureFullConversationDetail(activeId);
          if (!full) return;
          source = full.messages.map((node) => ({
            node,
            message: node.messages[node.selectIndex] ?? node.messages[0],
          }));
        }
        const idx = source.findIndex((item) => item.message.id === messageId);
        if (idx < 0) return;
        const ids = new Set<string>();
        for (let i = 0; i <= idx; i++) {
          ids.add(source[i].message.id);
        }
        setShareSelectedIds(ids);
        setShareSelecting(true);
      },
      [activeId, nodesOffset, selectedNodeMessages],
    );

    const handleToggleSelect = React.useCallback((messageId: string) => {
      setShareSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(messageId)) {
          next.delete(messageId);
        } else {
          next.add(messageId);
        }
        return next;
      });
    }, []);

    const handleCancelShare = React.useCallback(() => {
      setShareSelecting(false);
      setShareSelectedIds(new Set());
    }, []);

    const handleSelectAllToggle = React.useCallback(() => {
      setShareSelectedIds((prev) => {
        if (prev.size >= selectedNodeMessages.length) return new Set();
        return new Set(selectedNodeMessages.map((item) => item.message.id));
      });
    }, [selectedNodeMessages]);

    const handleConfirmShare = React.useCallback(() => {
      if (shareSelectedIds.size === 0) {
        setShareSelecting(false);
        return;
      }
      setShareSelecting(false);
      setShareDialogOpen(true);
    }, [shareSelectedIds.size]);

    React.useEffect(() => {
      setShareSelecting(false);
      setShareSelectedIds(new Set());
      setShareDialogOpen(false);
    }, [activeId]);

    // URL ?msg=<messageId> targets a specific search-hit message.
    const [searchParams] = useSearchParams();
    const focusMessageId = searchParams.get("msg");

    // Delay loading indicator by 250ms so fast local fetches don't flash a spinner.
    const [showLoadingHint, setShowLoadingHint] = React.useState(false);
    React.useEffect(() => {
      if (!detailLoading) {
        setShowLoadingHint(false);
        return;
      }
      const timer = window.setTimeout(() => setShowLoadingHint(true), 250);
      return () => window.clearTimeout(timer);
    }, [detailLoading]);

    React.useEffect(() => {
      if (!activeId || detailLoading || detailError || selectedNodeMessages.length === 0) {
        return;
      }
      if (!focusMessageId) {
        // No focused message: scroll to bottom once on open/switch; followOutput handles streaming.
        const bottomKey = `${activeId}:bottom`;
        if (didInitialScrollRef.current === bottomKey) return;
        didInitialScrollRef.current = bottomKey;
        const lastIndex = selectedNodeMessages.length - 1;
        const frame = window.requestAnimationFrame(() => {
          virtuosoRef.current?.scrollToIndex({ index: lastIndex, behavior: "auto", align: "end" });
        });
        return () => window.cancelAnimationFrame(frame);
      }
      // Focused message (search hit): search across all branches of each node to find its turn.
      // followOutput checks focusMessageId so it doesn't override scrollToIndex centering.
      const nodeIdx = selectedNodeMessages.findIndex((item) =>
        item.node.messages.some((m) => m.id === focusMessageId),
      );
      if (nodeIdx < 0) {
        // Hit may be outside the loaded window: load full history once per focusMessageId.
        if (nodesOffset > 0 && activeId && ensureFullForFocusRef.current !== focusMessageId) {
          ensureFullForFocusRef.current = focusMessageId;
          void ensureFullConversationDetail(activeId);
        }
        return;
      }
      const focusKey = `${activeId}:focus:${focusMessageId}`;
      if (didInitialScrollRef.current === focusKey) return;
      didInitialScrollRef.current = focusKey;
      // Retry scrollToIndex with increasing delays until Virtuoso finishes initial layout measurement.
      let cancelled = false;
      const timers = [100, 300, 600].map((d) =>
        window.setTimeout(() => {
          if (cancelled) return;
          virtuosoRef.current?.scrollToIndex({ index: nodeIdx, behavior: "auto", align: "start" });
        }, d),
      );
      return () => {
        cancelled = true;
        timers.forEach((t) => window.clearTimeout(t));
      };
    }, [activeId, detailError, detailLoading, focusMessageId, nodesOffset, selectedNodeMessages]);

    // Initial first-frame position via initialTopMostItemIndex to avoid jumping from index 0;
    // scrollToIndex effect above remains as fallback after async image/code layout.
    const initialLocation = React.useMemo(() => {
      if (focusMessageId) {
        const idx = selectedNodeMessages.findIndex((item) =>
          item.node.messages.some((m) => m.id === focusMessageId),
        );
        if (idx >= 0) return { index: idx, align: "start" as const };
      }
      return { index: Math.max(0, selectedNodeMessages.length - 1), align: "end" as const };
      // Read by Virtuoso on mount only (key=activeId remounts on conversation switch)
    }, [focusMessageId, selectedNodeMessages]);

    // Seed scroll indicator state during render on conversation switch (and on late detail load)
    // matching initialLocation, preventing the turn indicator or scroll button from flashing.
    const scrollSeedRef = React.useRef<{ activeId: string | null; wasEmpty: boolean } | null>(null);
    if (
      scrollSeedRef.current === null ||
      scrollSeedRef.current.activeId !== activeId ||
      (scrollSeedRef.current.wasEmpty && selectedNodeMessages.length > 0)
    ) {
      scrollSeedRef.current = { activeId, wasEmpty: selectedNodeMessages.length === 0 };
      setIsAtBottom(!focusMessageId);
      setIsAtTop(false);
    }

    // WeakMap cache keyed by message object so unchanged turns keep stable references
    // during streaming (avoiding full preview recomputation per chunk). Invalidated on locale change.
    const quickJumpCacheRef = React.useRef<{
      t: unknown;
      map: WeakMap<MessageDto, ConversationQuickJumpItem>;
    } | null>(null);
    if (quickJumpCacheRef.current === null || quickJumpCacheRef.current.t !== t) {
      quickJumpCacheRef.current = { t, map: new WeakMap() };
    }
    const quickJumpCache = quickJumpCacheRef.current.map;
    const quickJumpItems = React.useMemo(
      () =>
        selectedNodeMessages.map(({ message }) => {
          const hit = quickJumpCache.get(message);
          if (hit) return hit;
          const item: ConversationQuickJumpItem = {
            id: message.id,
            role: message.role,
            preview: getQuickJumpPreview(message, t),
          };
          quickJumpCache.set(message, item);
          return item;
        }),
      [quickJumpCache, selectedNodeMessages, t],
    );

    return (
      // @container/timeline: container query on the timeline itself so the quick-jump rail
      // checks pane width (not viewport width) to avoid overlapping messages in split panes.
      <div className="@container/timeline relative flex-1 min-h-0">
        {!activeId && !isHomeRoute ? (
          <ConversationEmptyState
            icon={<MessageSquare className="size-10" />}
            title={t("conversations.empty_state.select_title")}
            description={t("conversations.empty_state.select_description")}
          />
        ) : detailLoading ? (
          showLoadingHint ? (
            <ConversationEmptyState
              title={t("conversations.empty_state.loading_title")}
              description={t("conversations.empty_state.loading_description")}
            />
          ) : null
        ) : detailError ? (
          <ConversationEmptyState
            title={t("conversations.empty_state.error_title")}
            description={detailError}
          />
        ) : selectedNodeMessages.length === 0 ? (
          isGenerating ? (
            <div className="flex items-start px-4 py-2">
              <TypingIndicator className="px-1 py-2" />
            </div>
          ) : (
            <ConversationEmptyState
              icon={<MessageSquare className="size-10" />}
              title={t("conversations.empty_state.no_message_title")}
              description={t("conversations.empty_state.no_message_description")}
            />
          )
        ) : (
          <Virtuoso
            key={`${activeId ?? "home"}:${listRemountEpoch}`}
            ref={virtuosoRef}
            scrollerRef={(el) => {
              scrollerElRef.current = el;
            }}
            className="h-full"
            data={selectedNodeMessages}
            // Scroll anchoring for prepending older items; matches default behavior when offset=0.
            firstItemIndex={nodesOffset}
            startReached={handleStartReached}
            initialTopMostItemIndex={initialLocation}
            // Height estimate for unmeasured items (600px): limits first-frame mount to 1-2 long
            // messages, while short messages fill in on the same frame via skipAnimationFrameInResizeObserver.
            defaultItemHeight={600}
            // Measure sizes synchronously in ResizeObserver (eliminates multi-frame settle latency).
            // Safe because rangeChanged never re-renders this component (see QuickJumpOverlay).
            skipAnimationFrameInResizeObserver
            computeItemKey={(_, item) => item.message.id}
            // Use "auto" (instant) followOutput during streaming to avoid smooth-scroll jitter;
            // respects enableAutoScroll setting (does not affect initial open or scroll-to-bottom button).
            followOutput={(atBottom) =>
              focusMessageId || settings?.displaySetting.enableAutoScroll === false
                ? false
                : atBottom
                  ? "auto"
                  : false
            }
            atBottomStateChange={handleAtBottomStateChange}
            atTopStateChange={setIsAtTop}
            totalListHeightChanged={handleTotalListHeightChanged}
            rangeChanged={({ startIndex, endIndex }) => {
              // Convert global range indices to local indices and update QuickJumpOverlay imperatively
              // (never setState here to prevent React #185 loops).
              quickJumpRangeRef.current?.setRange(startIndex - nodesOffset, endIndex - nodesOffset);
            }}
            increaseViewportBy={overscanExpanded ? 800 : 0}
            components={VIRTUOSO_COMPONENTS}
            itemContent={(index, { node, message }) => {
              const model = message.modelId
                ? (modelById.get(message.modelId) ?? fallbackModel)
                : fallbackModel;
              // Convert global index (with firstItemIndex offset) back to local array index
              const localIndex = index - nodesOffset;
              const isLastLoaded = localIndex === selectedNodeMessages.length - 1;
              // Compaction boundary divider rendered below messages annotated with compaction_boundary.
              const dividerBelow = isCompactionBoundaryMessage(message);
              return (
                <div
                  id={getConversationMessageAnchorId(message.id)}
                  className={cn(
                    "mx-auto w-full max-w-3xl px-4 py-2 scroll-mt-24",
                    contentClassName,
                    !knownMessageIds.has(message.id) && "rikkahub-animate-fade-in-up",
                  )}
                >
                  <ChatMessage
                    node={node}
                    message={message}
                    loading={isGenerating && isLastLoaded}
                    awaitingApproval={awaitingApproval}
                    isLastMessage={isLastLoaded}
                    assistant={assistant}
                    model={model}
                    onEdit={onEdit}
                    onDelete={onDelete}
                    onFork={onFork}
                    onRegenerate={onRegenerate}
                    onSelectBranch={onSelectBranch}
                    onTranslate={onTranslate}
                    onToolApproval={onToolApproval}
                    selecting={shareSelecting}
                    selected={shareSelectedIds.has(message.id)}
                    onToggleSelect={handleToggleSelect}
                    onShare={handleShare}
                  />
                  {dividerBelow ? <CompactionDivider /> : null}
                </div>
              );
            }}
          />
        )}

        {!detailLoading && !detailError && activeId && selectedNodeMessages.length > 0 ? (
          <>
            {shareSelecting ? (
              <div className="absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-1 rounded-full border bg-background/95 p-1 shadow-lg">
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleCancelShare}
                  title={t("conversations.share.cancel", "Cancel Selection")}
                >
                  <X className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="px-2"
                  onClick={handleSelectAllToggle}
                  title={t("conversations.share.select_all", "Select / Deselect All")}
                >
                  <ListChecks className="size-4" />
                  <span className="ml-1 text-xs tabular-nums">{shareSelectedIds.size}</span>
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  className="px-2"
                  disabled={shareSelectedIds.size === 0}
                  onClick={handleConfirmShare}
                  title={t("conversations.share.confirm", "Export Selected Messages")}
                >
                  <Check className="size-4" />
                </Button>
              </div>
            ) : null}
            {showJumpToBottom ? (
              <Button
                aria-label={t("conversations.scroll_to_bottom", "Scroll to bottom")}
                className="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full shadow-md transition-all duration-200 hover:-translate-y-0.5 hover:shadow-lg dark:bg-background dark:hover:bg-muted"
                onClick={() => {
                  // Use instant jump beyond 3 screens (smooth scroll stalls across unmeasured items)
                  const el = scrollerElRef.current;
                  const far =
                    el instanceof HTMLElement &&
                    el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight * 3;
                  virtuosoRef.current?.scrollToIndex({
                    index: selectedNodeMessages.length - 1,
                    behavior: far ? "auto" : "smooth",
                    align: "end",
                  });
                }}
                size="icon"
                type="button"
                variant="outline"
              >
                <ArrowDown className="size-4" />
              </Button>
            ) : null}
            {canQuickJump ? (
              <QuickJumpOverlay
                ref={quickJumpRangeRef}
                seedKey={`${activeId ?? "home"}:${selectedNodeMessages.length === 0}`}
                initialIndex={initialLocation.index}
                itemCount={selectedNodeMessages.length}
                isAtBottom={isAtBottom}
                isAtTop={isAtTop}
                items={quickJumpItems}
                onItemClick={(index) =>
                  virtuosoRef.current?.scrollToIndex({ index, behavior: "smooth", align: "start" })
                }
              />
            ) : null}
          </>
        ) : null}
        <ShareExportDialog
          open={shareDialogOpen}
          onOpenChange={setShareDialogOpen}
          messages={selectedNodeMessages
            .filter((item) => shareSelectedIds.has(item.message.id))
            .map((item) => item.message)}
          title={conversationTitle ?? ""}
        />
      </div>
    );
  },
);

export function meta() {
  return [
    { title: i18n.t("page:conversations.meta.title") },
    {
      name: "description",
      content: i18n.t("page:conversations.meta.description"),
    },
  ];
}

export default function ConversationsPage() {
  const workbench = useWorkbenchController();

  return (
    <WorkbenchProvider value={workbench}>
      <ConversationsPageInner />
    </WorkbenchProvider>
  );
}

// ===== Split Panes: Per-Column Conversation View =====
// Encapsulates stream subscription, drafts, editing state, and conversation dialogs per column
// so typing/streaming only re-renders the owning pane. Page level handles sidebar, tabs, hotkeys, and workbench.

type CurrentAssistantValue = ReturnType<typeof useCurrentAssistant>["currentAssistant"];

interface ConversationPaneViewProps {
  /** Container owning this column (multiple containers can be visible side by side). */
  container: ContainerKey;
  /** Pane index of this column within its container. */
  paneIndex: number;
  /** Whether this column is focused (route and sidebar follow it). */
  focused: boolean;
  /** Conversation for this column: route-authoritative when focused (null = new chat), else pane active tab. */
  conversationId: string | null;
  isHomeRoute: boolean;
  homeDraftId: string;
  setHomeDraftId: React.Dispatch<React.SetStateAction<string>>;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  navigate: ReturnType<typeof useNavigate>;
  refreshList: () => void;
  settings: Settings | null;
  conversations: ConversationListDto[];
  activeWorkspace?: React.ComponentProps<typeof WorkspaceEmptyState>["workspace"];
  currentAssistantId: ReturnType<typeof useCurrentAssistant>["currentAssistantId"];
  currentAssistant: CurrentAssistantValue;
  onRenameConversation: (conversationId: string, title: string) => Promise<void>;
  onFocusPane: (container: ContainerKey, index: number) => void;
}

const ConversationPaneView = React.memo(function ConversationPaneView({
  container,
  paneIndex,
  focused,
  conversationId,
  isHomeRoute,
  homeDraftId,
  setHomeDraftId,
  setActiveId,
  navigate,
  refreshList,
  settings,
  conversations,
  activeWorkspace,
  currentAssistantId,
  currentAssistant,
  onRenameConversation,
  onFocusPane,
}: ConversationPaneViewProps) {
  const { t } = useTranslation("page");
  const activeId = conversationId;
  // Unfocused columns always have a conversation; empty new-chat state belongs only to the focused column.
  const paneIsHome = focused && isHomeRoute;

  // Editing state is stored globally per conversation (editing-store) so switching away and back
  // preserves the edit target.
  const editingSession = useConversationEditingSession(activeId);
  const beginEdit = useEditingStore((state) => state.beginEdit);
  const endEdit = useEditingStore((state) => state.endEdit);
  const [compressDialogOpen, setCompressDialogOpen] = React.useState(false);
  const [compressTargetTokens, setCompressTargetTokens] = React.useState(2000);
  const [compressKeepRecent, setCompressKeepRecent] = React.useState(32);
  const [compressAdditionalPrompt, setCompressAdditionalPrompt] = React.useState("");
  // Compaction state lives in global compress-store so busy lock, spinner, and cancel handle
  // survive unmounts.
  const compressing = useConversationCompressing(activeId);
  const [translationDialogMessageId, setTranslationDialogMessageId] = React.useState<string | null>(
    null,
  );
  const [translationLanguage, setTranslationLanguage] = React.useState(() => navigator.language || "en-US");
  const [translatingMessage, setTranslatingMessage] = React.useState(false);
  const [systemPromptDialogOpen, setSystemPromptDialogOpen] = React.useState(false);
  const [systemPromptDraft, setSystemPromptDraft] = React.useState("");

  // Hold stream subscription at pane top level (decoupled from timeline mount); same conversation shares one stream.
  useConversationSubscription(activeId);
  // Narrow selectors returning scalars/stable refs so the pane shell doesn't re-render during streaming.
  const conversationAssistantId = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.assistantId ?? null) : null,
  );
  const conversationSystemPrompt = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.systemPrompt ?? null) : null,
  );
  const conversationIsGenerating = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.isGenerating ?? false) : false,
  );
  // Outbound message queue snapshot from SSE (null when empty).
  const conversationMessageQueue = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.messageQueue ?? null) : null,
  );
  const hasDetail = useConversationStore((state) =>
    activeId ? state.entries[activeId]?.detail != null : false,
  );
  const hasMessages = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.detail?.messages.length ?? 0) > 0 : false,
  );
  // P5: Workspace manual compaction uses native pi compaction (hides UI-history token/keep params).
  const isWorkspaceConversation = useConversationStore((state) =>
    activeId ? Boolean(state.entries[activeId]?.detail?.workspaceId) : false,
  );
  const detailLoading = useConversationStore((state) => {
    if (!activeId) return false;
    const entry = state.entries[activeId];
    return (entry?.subscribing ?? false) && (entry?.detail ?? null) === null;
  });
  const detailError = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.error ?? null) : null,
  );
  const chatSuggestions =
    useConversationStore((state) =>
      activeId ? state.entries[activeId]?.detail?.chatSuggestions : undefined,
    ) ?? EMPTY_SUGGESTIONS;

  const {
    draftKey,
    setDraftText,
    handleSubmit,
    replaceDraft,
    clearCurrentDraft,
    getCurrentSubmitParts,
  } = useDraftInputController({
    container,
    activeId,
    isHomeRoute: paneIsHome,
    homeDraftId,
    setHomeDraftId,
    setActiveId,
    navigate,
    refreshList,
  });

  const activeConversationMeta = conversations.find((item) => item.id === activeId);
  const activeAssistantForConversation = React.useMemo(() => {
    const assistantId =
      conversationAssistantId ?? activeConversationMeta?.assistantId ?? currentAssistantId;
    return (
      settings?.assistants.find((assistant) => assistant.id === assistantId) ??
      currentAssistant ??
      null
    );
  }, [
    activeConversationMeta?.assistantId,
    conversationAssistantId,
    currentAssistant,
    currentAssistantId,
    settings,
  ]);
  const canOverrideConversationSystemPrompt =
    activeAssistantForConversation?.allowConversationSystemPrompt === true;

  React.useEffect(() => {
    if (!systemPromptDialogOpen) return;
    setSystemPromptDraft(
      conversationSystemPrompt ?? activeAssistantForConversation?.systemPrompt ?? "",
    );
  }, [
    activeAssistantForConversation?.allowConversationSystemPrompt,
    activeAssistantForConversation?.systemPrompt,
    conversationSystemPrompt,
    systemPromptDialogOpen,
  ]);

  const isNewChat = paneIsHome && !activeId;
  const showSuggestions =
    Boolean(activeId) && !detailLoading && !detailError && chatSuggestions.length > 0;
  const displaySuggestions = showSuggestions ? chatSuggestions : EMPTY_SUGGESTIONS;

  /** Focus this column before route changes (fork/new rely on route syncing into the focused column). */
  const focusSelf = React.useCallback(() => {
    useContainerTabsStore.getState().focusPane(container, paneIndex);
  }, [container, paneIndex]);

  const handleToolApproval = React.useCallback(
    async (toolCallId: string, approved: boolean, reason: string, answer?: string) => {
      if (!activeId) return;
      await api.post<{ status: string }>(`conversations/${activeId}/tool-approval`, {
        toolCallId,
        approved,
        reason,
        ...(answer != null ? { answer } : {}),
      });
    },
    [activeId],
  );

  const handleRegenerate = React.useCallback(
    async (messageId: string) => {
      if (!activeId) return;
      try {
        await api.post<{ status: string }>(`conversations/${activeId}/regenerate`, {
          messageId,
        });
        refreshList();
      } catch (error) {
        // Server returns 409 if regenerate races with compaction; surface localized error.
        const coded =
          error instanceof ApiError && error.errorCode
            ? t(`conversations.compress.error.${error.errorCode}`, { defaultValue: error.message })
            : undefined;
        toast.error(coded ?? (error instanceof Error ? error.message : String(error)));
      }
    },
    [activeId, refreshList, t],
  );

  const handleSelectBranch = React.useCallback(
    async (nodeId: string, selectIndex: number) => {
      if (!activeId) return;
      await api.post<{ status: string }>(`conversations/${activeId}/nodes/${nodeId}/select`, {
        selectIndex,
      });
    },
    [activeId],
  );

  const handleDeleteMessage = React.useCallback(
    async (messageId: string) => {
      if (!activeId) return;
      await api.delete<{ status: string }>(`conversations/${activeId}/messages/${messageId}`);
      // Clear orphaned edit target and draft when the edited message is deleted.
      if (useEditingStore.getState().byConversation[activeId]?.messageId === messageId) {
        endEdit(activeId);
        clearCurrentDraft();
      }
    },
    [activeId, clearCurrentDraft, endEdit],
  );

  const handleForkMessage = React.useCallback(
    async (messageId: string) => {
      if (!activeId) return;
      const response = await api.post<{ conversationId: string }>(
        `conversations/${activeId}/fork`,
        {
          messageId,
        },
      );
      // Focus this pane before opening forked conversation so route sync attaches it here.
      focusSelf();
      setActiveId(response.conversationId);
      navigate(`/c/${response.conversationId}`);
      refreshList();
    },
    [activeId, focusSelf, navigate, refreshList, setActiveId],
  );

  const handleTranslateMessage = React.useCallback(async (messageId: string) => {
    setTranslationDialogMessageId(messageId);
  }, []);

  const handleConfirmTranslateMessage = React.useCallback(async () => {
    if (!activeId || !translationDialogMessageId) return;
    setTranslatingMessage(true);
    try {
      // R7-4: Translation endpoint returns 202 immediately and streams results via SSE.
      await api.post<{ status: string; translation?: string }>(
        `conversations/${activeId}/messages/${translationDialogMessageId}/translate`,
        { targetLanguage: translationLanguage },
      );
      setTranslationDialogMessageId(null);
      refreshConversation(activeId);
      refreshList();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("conversations.translate.failed"));
    } finally {
      setTranslatingMessage(false);
    }
  }, [activeId, refreshList, translationDialogMessageId, translationLanguage]);

  const handleStartEdit = React.useCallback(
    (message: MessageDto) => {
      if (!activeId || (message.role !== "USER" && message.role !== "ASSISTANT")) return;

      const draft = toEditDraft(message);
      if (!draft) return;

      beginEdit(activeId, {
        messageId: message.id,
        sourceParts: draft.sourceParts,
        textPartIndex: draft.textPartIndex,
      });
      replaceDraft(draft.text, draft.attachments);
    },
    [activeId, beginEdit, replaceDraft],
  );

  const handleCancelEdit = React.useCallback(() => {
    if (activeId) endEdit(activeId);
    clearCurrentDraft();
  }, [activeId, clearCurrentDraft, endEdit]);

  const handleClickSuggestion = React.useCallback(
    (suggestion: string) => {
      if (editingSession && activeId) {
        endEdit(activeId);
      }
      if (draftKey) setDraftText(draftKey, suggestion);
    },
    [activeId, draftKey, editingSession, endEdit, setDraftText],
  );

  const handleSend = React.useCallback(async () => {
    // Defense-in-depth guard: block sending while attachments are still parsing even for
    // shortcut/programmatic paths that bypass chat-input's disabled button.
    const draftPartsForGate = getCurrentSubmitParts();
    const parsingIds = useChatInputStore.getState().parsingFileIds;
    if (
      parsingIds.length > 0 &&
      draftPartsForGate.some((part) => {
        const fileId = part.metadata?.fileId;
        return typeof fileId === "number" && parsingIds.includes(fileId);
      })
    ) {
      toast.info(t("input:chat.parsing_send_blocked"));
      return;
    }

    if (!editingSession) {
      await handleSubmit();
      refreshList();
      return;
    }

    if (!activeId) return;

    const draftParts = draftPartsForGate;
    if (draftParts.length === 0) return;

    const nextParts = buildEditedParts(editingSession, draftParts);

    await api.post<{ status: string }>(
      `conversations/${activeId}/messages/${editingSession.messageId}/edit`,
      { parts: stripEditDraftMetadata(nextParts) },
    );

    endEdit(activeId);
    clearCurrentDraft();
  }, [
    activeId,
    clearCurrentDraft,
    editingSession,
    endEdit,
    getCurrentSubmitParts,
    handleSubmit,
    refreshList,
    t,
  ]);

  const handleCompressConversation = React.useCallback(() => {
    if (!activeId) return;
    setCompressDialogOpen(true);
  }, [activeId]);

  // Extract plain text from the last 3 turns (6 messages, max 4000 chars) as context for prompt optimization.
  const getOptimizeContext = React.useCallback((): string => {
    // Read on demand on click (no subscription) to avoid widening re-render surface
    const detail = activeId ? useConversationStore.getState().entries[activeId]?.detail : null;
    if (!detail || detail.messages.length === 0) return "";
    const recent = detail.messages
      .slice(-6)
      .map((node) => node.messages[node.selectIndex] ?? node.messages[0]);
    const lines: string[] = [];
    for (const message of recent) {
      if (!message) continue;
      if (message.role !== "USER" && message.role !== "ASSISTANT") continue;
      const text = message.parts
        .filter((p) => p.type === "text")
        .map((p) => String((p as { text?: string }).text ?? ""))
        .join("")
        .trim();
      if (!text) continue;
      lines.push(
        `${message.role === "USER" ? t("conversations.optimize_context.user") : t("conversations.optimize_context.assistant")}: ${text}`,
      );
    }
    return lines.join("\n\n").slice(0, 4000);
  }, [activeId]);

  // Shared compaction runner used by both the compaction dialog and /compact slash command.
  const performCompress = React.useCallback(
    async (
      params: { additionalPrompt: string; targetTokens?: number; keepRecentMessages?: number },
      errorPrefix = "",
    ) => {
      if (!activeId) return;
      // Capture initiating conversation id so begin/end/refresh apply to it even if user switches away.
      const conversationId = activeId;
      const controller = new AbortController();
      useCompressStore.getState().begin(conversationId, controller);
      try {
        // Server returns status "aborted" if canceled before fetch closed; show lightweight cancel toast.
        const result = await api.post<{ status: string }>(`conversations/${conversationId}/compress`, params, {
          timeout: false,
          signal: controller.signal,
        });
        setCompressDialogOpen(false);
        if (result.status === "aborted") {
          toast.info(t("conversations.compress.aborted"));
        } else {
          refreshConversation(conversationId);
          refreshList();
          toast.success(
            isWorkspaceConversation
              ? t("conversations.compress.workspace_success")
              : t("conversations.compress.success"),
          );
        }
      } catch (error) {
        // R7-4: User cancellation is not an error; show a brief confirmation that context is unchanged.
        if (controller.signal.aborted) {
          toast.info(t("conversations.compress.aborted"));
        } else {
          // Look up localized message by CodedError code, falling back to backend message.
          const coded =
            error instanceof ApiError && error.errorCode
              ? t(`conversations.compress.error.${error.errorCode}`, { defaultValue: error.message })
              : undefined;
          const message =
            coded ?? (error instanceof Error ? error.message : t("conversations.compress.failed"));
          toast.error(`${errorPrefix}${message}`);
        }
      } finally {
        useCompressStore.getState().end(conversationId);
      }
    },
    [activeId, isWorkspaceConversation, refreshList],
  );

  const handleConfirmCompressConversation = React.useCallback(async () => {
    await performCompress({
      targetTokens: compressTargetTokens,
      additionalPrompt: compressAdditionalPrompt,
      keepRecentMessages: compressKeepRecent,
    });
  }, [compressAdditionalPrompt, compressKeepRecent, compressTargetTokens, performCompress]);

  // ── Slash Commands: server manifest + frontend dispatch table ──────────────
  const availableSlashCommands = useAvailableCommands(activeId);
  // Returning false means rejected (e.g. busy), prompting chat-input to restore the raw text.
  const slashExecutors: Record<string, (argument: string) => Promise<boolean | void>> = React.useMemo(
    () => ({
      // /compact [instructions] -> shared compaction runner; reject with toast if already compacting.
      compact: async (argument: string) => {
        if (compressing) {
          toast.error(t("conversations.compress.busy"));
          return false;
        }
        await performCompress({ additionalPrompt: argument }, "/compact ");
      },
      plan: async () => {
        if (!activeId) {
          toast.info("Switched to Plan Mode 📋");
          return;
        }
        try {
          await api.post(`conversations/${activeId}/agent-mode`, { mode: "plan" });
          await refreshList();
          toast.success("Switched to Plan Mode 📋 (Read-only analysis & plan proposal)");
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Failed to switch mode");
        }
      },
      build: async () => {
        if (!activeId) {
          toast.info("Switched to Build Mode 🔨");
          return;
        }
        try {
          await api.post(`conversations/${activeId}/agent-mode`, { mode: "build" });
          await refreshList();
          toast.success("Switched to Build Mode 🔨 (Full execution unlocked)");
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Failed to switch mode");
        }
      },
    }),
    [activeId, compressing, performCompress, refreshList, t],
  );
  // Hide server-advertised commands that have no frontend handler and log a warning.
  const slashCommands = React.useMemo(() => {
    let known = availableSlashCommands.filter((command) => command.name in slashExecutors);
    // Mode-aware slash command filtering (Pyth0nkod3r parity):
    // In Plan mode, hide /plan and offer /build. In Build mode, hide /build and offer /plan.
    const currentMode = activeConversationMeta?.agentMode ?? "build";
    if (currentMode === "plan") {
      known = known.filter((c) => c.name !== "plan");
    } else {
      known = known.filter((c) => c.name !== "build");
    }
    if (known.length !== availableSlashCommands.length) {
      const missing = availableSlashCommands.filter((c) => !(c.name in slashExecutors)).map((c) => c.name);
      console.warn("[slash-commands] Server manifest contains unimplemented frontend commands (hidden):", missing);
    }
    return known;
  }, [availableSlashCommands, slashExecutors]);
  const handleSlashCommand = React.useCallback(
    async (name: string, argument: string) => {
      return await slashExecutors[name]?.(argument);
    },
    [slashExecutors],
  );

  const handleStop = React.useCallback(async () => {
    if (!activeId) return;
    await api.post<{ status: string }>(`conversations/${activeId}/stop`);
  }, [activeId]);

  // Hands-free voice mode loop; available only when the selected ASR service supports server-VAD.
  const voiceState = useVoiceModeState();
  const voiceActive = voiceState.phase !== "off";
  const selectedAsrProvider = React.useMemo(
    () => settings?.asrProviders?.find((item) => item.id === settings?.selectedASRProviderId) ?? null,
    [settings],
  );
  const voiceCapable = Boolean(settings?.selectedASRProviderId && selectedAsrProvider);
  const handleToggleVoiceMode = React.useCallback(() => {
    if (voiceActive) {
      voiceMode.stop();
      return;
    }
    if (!activeId) return;
    if (!settings?.selectedASRProviderId || !selectedAsrProvider) {
      toast.error(t("input:voice.not_configured"));
      return;
    }
    const sampleRate = Number(
      selectedAsrProvider.sampleRate || (selectedAsrProvider.type === "openai_realtime" ? 24000 : 16000),
    );
    voiceMode.start(activeId, selectedAsrProvider.id, sampleRate);
  }, [voiceActive, activeId, settings?.selectedASRProviderId, selectedAsrProvider, t]);

  const handleSaveConversationSystemPrompt = React.useCallback(async () => {
    if (!activeId || activeAssistantForConversation?.allowConversationSystemPrompt !== true) return;
    await api.post<{ status: string }>(`conversations/${activeId}/system-prompt`, {
      systemPrompt: systemPromptDraft,
    });
    setSystemPromptDialogOpen(false);
    refreshConversation(activeId);
    refreshList();
    toast.success(t("conversations.custom_prompt.saved"));
  }, [
    activeAssistantForConversation?.allowConversationSystemPrompt,
    activeId,
    refreshList,
    systemPromptDraft,
  ]);

  const handleSaveConversationSystemPromptValue = React.useCallback(
    async (systemPrompt: string) => {
      if (!activeId || activeAssistantForConversation?.allowConversationSystemPrompt !== true)
        return;
      await api.post<{ status: string }>(`conversations/${activeId}/system-prompt`, {
        systemPrompt,
      });
      setSystemPromptDraft(systemPrompt);
      refreshConversation(activeId);
      refreshList();
      toast.success(t("conversations.custom_prompt.saved"));
    },
    [activeAssistantForConversation?.allowConversationSystemPrompt, activeId, refreshList],
  );

  // Unified 3-zone drop target (left/center/right) for both conversation tabs and container tabs:
  // left/right splits into a new column/group; center merges into the current column/group.
  // Reads drag payload from in-memory store (dataTransfer is unavailable during dragover).
  const dragPayload = useTabDragStore((state) => state.dragging);
  const [dropZone, setDropZone] = React.useState<"left" | "center" | "right" | null>(null);

  const resolveDropZone = (event: React.DragEvent<HTMLDivElement>): "left" | "center" | "right" => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = (event.clientX - rect.left) / Math.max(1, rect.width);
    return ratio < 0.25 ? "left" : ratio > 0.75 ? "right" : "center";
  };

  const handleZoneDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const payload = useTabDragStore.getState().dragging;
    setDropZone(null);
    useTabDragStore.getState().setDragging(null);
    if (!payload) return;
    const store = useContainerTabsStore.getState();
    const zone = resolveDropZone(event);

    if (payload.kind === "container") {
      const selfDrag = payload.container === container;
      // Center = merge into this group (no-op if dragging this group's focused container).
      if (selfDrag && zone === "center") return;
      if (zone === "center") {
        // Focus this column first so activation replaces this group's active container.
        store.focusPane(container, paneIndex);
        store.activateContainer(payload.container);
      } else {
        // Split into a new group to the left/right; when dragging this group's focused container,
        // anchor against another member of the same group.
        const anchor = selfDrag ? groupSiblingOf(store.groups, container) : container;
        // Store guards self-anchor / max columns / sole member; surface reason when rejected.
        if (
          anchor === null ||
          !store.splitContainerBeside(payload.container, anchor, zone === "left" ? "left" : "right")
        ) {
          toast.error(t("workspace.tabs.split_full", { max: MAX_PANES }));
          return;
        }
      }
      // Re-read updated store state to navigate to the container's active conversation.
      const next = useContainerTabsStore.getState();
      const panes = next.panes[payload.container] ?? [];
      const focus = Math.max(
        0,
        Math.min(next.focusedPane[payload.container] ?? 0, panes.length - 1),
      );
      const target = panes[focus]?.active ?? null;
      navigate(target ? `/c/${target}` : "/");
      return;
    }

    // Conversation tabs only move within their own container.
    if (payload.container !== container) return;
    if (zone === "center") {
      store.moveConversationToPane(container, payload.conversationId, paneIndex);
    } else {
      const ok = store.splitConversation(
        container,
        payload.conversationId,
        zone === "left" ? paneIndex : paneIndex + 1,
      );
      // Fall back to moving into this column if split is rejected (max columns / sole tab).
      if (!ok) store.moveConversationToPane(container, payload.conversationId, paneIndex);
    }
    navigate(`/c/${payload.conversationId}`);
  };

  // Whether this column accepts the current drag (controls mounting the drop overlay).
  // Dragging this group's focused container is accepted only if another member remains in the group.
  const selfContainerDrag = dragPayload?.kind === "container" && dragPayload.container === container;
  const selfSplittable = useContainerTabsStore(
    (state) => groupSiblingOf(state.groups, container) !== null,
  );
  const dropActive =
    dragPayload !== null &&
    (dragPayload.kind === "container"
      ? dragPayload.container !== container || selfSplittable
      : dragPayload.container === container);
  // Offset overlay below the tab bar when dragging a conversation tab; cover full column for containers.
  const hasTabStrip = useContainerTabsStore(
    (state) => (state.panes[container]?.[paneIndex]?.tabs.length ?? 0) > 0,
  );
  const overlayTop = dragPayload?.kind === "conversation" && hasTabStrip ? "top-9" : "top-0";

  return (
    <PaneContainerProvider container={container}>
    <div
      className="relative flex h-full min-h-0 flex-1 flex-col"
      // Clicking an unfocused column focuses it and navigates to its active conversation,
      // skipping clicks on tab buttons (data-tab-nav) which handle their own navigation.
      onMouseDownCapture={
        focused
          ? undefined
          : (event) => {
              if ((event.target as HTMLElement).closest("[data-tab-nav]")) return;
              onFocusPane(container, paneIndex);
            }
      }
    >
      <ConversationTabStrip
        container={container}
        paneIndex={paneIndex}
        focused={focused}
        conversations={conversations}
        onRename={onRenameConversation}
        trailing={
          canOverrideConversationSystemPrompt ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setSystemPromptDialogOpen(true)}
              disabled={!hasDetail}
              aria-label={t("conversations.custom_prompt.edit_aria")}
              title={t("conversations.custom_prompt.edit_aria")}
            >
              <Pencil className="size-4" />
            </Button>
          ) : null
        }
      />

      <div
        className={cn(
          "flex flex-1 flex-col min-h-0 overflow-hidden",
          isNewChat && "justify-center",
        )}
      >
        {!isNewChat && (
          <>
            {canOverrideConversationSystemPrompt && hasDetail ? (
              <ConversationSystemPromptButton
                value={conversationSystemPrompt}
                onSave={handleSaveConversationSystemPromptValue}
              />
            ) : null}
            <div className="relative flex min-h-0 flex-1">
              <ConversationTimeline
                activeId={activeId}
                isHomeRoute={paneIsHome}
                settings={settings}
                onEdit={handleStartEdit}
                onDelete={handleDeleteMessage}
                onFork={handleForkMessage}
                onRegenerate={handleRegenerate}
                onSelectBranch={handleSelectBranch}
                onTranslate={handleTranslateMessage}
                onToolApproval={handleToolApproval}
              />
            </div>
          </>
        )}

        <div>
          {isNewChat &&
            (activeWorkspace ? (
              <WorkspaceEmptyState workspace={activeWorkspace} onPrompt={handleClickSuggestion} />
            ) : (
              <div className="mb-6 text-center">
                <EmptyGreeting />
              </div>
            ))}
          {/* Chunked TTS bar is a global singleton; render only in the focused pane. */}
          {focused ? <TtsPlayBar /> : null}
          {/* Per-pane transient engine status bar (P5). */}
          <EngineStatusBar conversationId={activeId} />
          {/* Voice mode banner (hands-free loop; unmounted when off). */}
          {voiceActive && activeId ? (
            <VoiceModeBanner onEnd={() => voiceMode.stop()} onRetry={handleToggleVoiceMode} />
          ) : null}
          <ChatInputArea
            draftKey={draftKey}
            slashCommands={slashCommands}
            onSlashCommand={handleSlashCommand}
            /* Outbound queue tab attached to the top edge of the input card (omitted when empty). */
            queueSlot={
              activeId && conversationMessageQueue && conversationMessageQueue.items.length > 0 ? (
                <MessageQueuePanel conversationId={activeId} queue={conversationMessageQueue} />
              ) : null
            }
            isGenerating={conversationIsGenerating}
            disabled={detailLoading || Boolean(detailError)}
            isEditing={Boolean(editingSession)}
            suggestions={displaySuggestions}
            onSuggestionClick={handleClickSuggestion}
            onCancelEdit={editingSession ? handleCancelEdit : undefined}
            shouldDeleteFileOnRemove={shouldDeleteAttachmentFileOnRemove}
            onSend={handleSend}
            onStop={activeId ? handleStop : undefined}
            onExportConversation={
              hasMessages
                ? async (includeReasoning: boolean) => {
                    // Load full history before exporting when windowed; abort on failure.
                    const detail = activeId ? await ensureFullConversationDetail(activeId) : null;
                    if (!detail) {
                      if (activeId) toast.error(t("conversations.errors.load_detail_failed"));
                      return;
                    }
                    const content = await convertConversationToMarkdown(detail, includeReasoning);
                    const filename = safeMarkdownFilename(detail.title || "conversation");
                    // Desktop shell saves to disk and reveals file; browser triggers download.
                    await exportTextFile(content, filename);
                  }
                : undefined
            }
            onCompressConversation={hasMessages ? handleCompressConversation : undefined}
            getOptimizeContext={getOptimizeContext}
            conversationId={activeId}
            onToggleVoiceMode={voiceCapable || voiceActive ? handleToggleVoiceMode : undefined}
            voiceModeActive={voiceActive}
          />
        </div>
      </div>

      {dropActive ? (
        // 3-zone drop overlay; mounted only when this column accepts the active drag.
        <div
          className={cn("absolute inset-x-0 bottom-0 z-30", overlayTop)}
          onDragOver={(event) => {
            const zone = resolveDropZone(event);
            // Disable center zone when dragging this group's focused container onto itself (no-op).
            if (selfContainerDrag && zone === "center") {
              setDropZone(null);
              return;
            }
            event.preventDefault();
            setDropZone(zone);
          }}
          onDragLeave={() => setDropZone(null)}
          onDrop={handleZoneDrop}
        >
          {(["left", "center", "right"] as const).map((zone) => (
            <div
              key={zone}
              className={cn(
                "pointer-events-none absolute inset-y-1 flex items-center justify-center rounded-xl transition-all duration-150",
                zone === "left" && "left-1 w-1/4",
                zone === "center" && "left-1/4 right-1/4",
                zone === "right" && "right-1 w-1/4",
                dropZone === zone
                  ? "bg-primary/10 ring-1 ring-primary/30"
                  : "ring-1 ring-transparent",
              )}
            >
              {dropZone === zone ? (
                <span className="rounded-full bg-[var(--ds-surface-100)] px-2.5 py-1 text-mini font-medium text-[var(--ds-text-secondary)] shadow-[var(--ds-elevation-100)]">
                  {t(
                    zone === "center"
                      ? "workspace.tabs.drop_hint_merge"
                      : "workspace.tabs.drop_hint_split",
                  )}
                </span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <Dialog
        open={compressDialogOpen}
        onOpenChange={(open) => !compressing && setCompressDialogOpen(open)}
      >
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("conversations.compress.dialog_title")}</DialogTitle>
            <DialogDescription>
              {isWorkspaceConversation
                ? t("conversations.compress.workspace_description")
                : t("conversations.compress.dialog_description")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-5">
            {/* P5: Workspace conversations use native pi compaction; hide UI-history params. */}
            {!isWorkspaceConversation ? (
              <>
                <div className="space-y-2">
                  <div className="text-sm font-medium">{t("conversations.compress.target_tokens")}</div>
                  <div className="grid grid-cols-4 gap-2">
                    {COMPRESS_TOKEN_OPTIONS.map((value) => (
                      <Button
                        key={value}
                        type="button"
                        variant={compressTargetTokens === value ? "default" : "outline"}
                        onClick={() => setCompressTargetTokens(value)}
                      >
                        {value}
                      </Button>
                    ))}
                  </div>
                  <Input
                    type="number"
                    min={256}
                    value={compressTargetTokens}
                    onChange={(event) =>
                      setCompressTargetTokens(Math.max(256, Number(event.target.value) || 2000))
                    }
                  />
                </div>
                <div className="space-y-2">
                  <div className="text-sm font-medium">{t("conversations.compress.keep_recent")}</div>
                  <div className="grid grid-cols-4 gap-2">
                    {COMPRESS_KEEP_OPTIONS.map((value) => (
                      <Button
                        key={value}
                        type="button"
                        variant={compressKeepRecent === value ? "default" : "outline"}
                        onClick={() => setCompressKeepRecent(value)}
                      >
                        {value}
                      </Button>
                    ))}
                  </div>
                </div>
              </>
            ) : null}
            <label className="block space-y-2">
              <span className="text-sm font-medium">
                {t("conversations.compress.additional_prompt")}
              </span>
              <Textarea
                value={compressAdditionalPrompt}
                onChange={(event) => setCompressAdditionalPrompt(event.target.value)}
                placeholder={t("conversations.compress.additional_placeholder")}
                className="min-h-28"
              />
            </label>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                // R7-4: Cancel aborts an in-flight compaction (backend leaves conversation intact).
                if (activeId) useCompressStore.getState().cancel(activeId);
                setCompressDialogOpen(false);
              }}
            >
              {t("conversations.compress.cancel")}
            </Button>
            <Button
              type="button"
              disabled={compressing}
              onClick={() => void handleConfirmCompressConversation()}
            >
              {compressing ? <Loader2 className="size-4 animate-spin" /> : null}
              {t("conversations.compress.start")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={Boolean(translationDialogMessageId)}
        onOpenChange={(open) => {
          if (!open && !translatingMessage) setTranslationDialogMessageId(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("conversations.translate.dialog_title")}</DialogTitle>
            <DialogDescription>{t("conversations.translate.dialog_description")}</DialogDescription>
          </DialogHeader>
          <Select value={translationLanguage} onValueChange={setTranslationLanguage}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {TRANSLATION_LANGUAGES.map((language) => (
                <SelectItem key={language.value} value={language.value}>
                  {t(`conversations.translate.lang.${language.value}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={translatingMessage}
              onClick={() => setTranslationDialogMessageId(null)}
            >
              {t("conversations.translate.cancel")}
            </Button>
            <Button
              type="button"
              disabled={translatingMessage}
              onClick={() => void handleConfirmTranslateMessage()}
            >
              {translatingMessage ? <Loader2 className="size-4 animate-spin" /> : null}
              {t("conversations.translate.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={systemPromptDialogOpen} onOpenChange={setSystemPromptDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("conversations.custom_prompt.dialog_title")}</DialogTitle>
            <DialogDescription>
              {t("conversations.custom_prompt.dialog_description")}
            </DialogDescription>
          </DialogHeader>
          <Textarea
            value={systemPromptDraft}
            onChange={(event) => setSystemPromptDraft(event.target.value)}
            className="min-h-72 font-mono text-xs leading-relaxed"
            placeholder={t("conversations.custom_prompt.dialog_placeholder")}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setSystemPromptDialogOpen(false)}>
              {t("conversations.custom_prompt.cancel")}
            </Button>
            <Button onClick={() => void handleSaveConversationSystemPrompt()} disabled={!activeId}>
              {t("conversations.custom_prompt.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
    </PaneContainerProvider>
  );
});

function ConversationsPageInner() {
  const { t } = useTranslation("page");
  const navigate = useNavigate();
  const { id: routeId } = useParams();
  const isHomeRoute = !routeId;
  const isMobile = useIsMobile();
  const { panel, closePanel } = useWorkbench();

  const { settings, assistants, currentAssistantId, currentAssistant } = useCurrentAssistant();
  const { conversations, activeId, setActiveId, loading, error, hasMore, loadMore, refreshList } =
    useConversationList({ currentAssistantId, routeId, autoSelectFirst: !isHomeRoute });

  const [homeDraftId, setHomeDraftId] = React.useState(() => createHomeDraftId());

  const activeConversation = conversations.find((item) => item.id === activeId);
  // ===== Two-Level Tabs (Workspaces) =====
  // Route /c/:id is authoritative: once a conversation's container (workspaceId) is known,
  // open its container and tab (focusing an existing pane if already open).
  const detailWorkspaceId = useConversationStore((state) =>
    activeId ? state.entries[activeId]?.detail?.workspaceId : undefined,
  );
  React.useEffect(() => {
    if (!activeId) return;
    const workspaceId = activeConversation ? activeConversation.workspaceId : detailWorkspaceId;
    if (workspaceId === undefined) return; // Container unknown until list/detail arrives
    useContainerTabsStore.getState().openConversation(workspaceId ?? CHAT_CONTAINER, activeId);
  }, [activeId, activeConversation, detailWorkspaceId]);
  const activeContainer = useContainerTabsStore((state) => state.activeTab);
  // Each column resolves its own workspace entity for empty-state display.
  const workspaces = useWorkspaceStore((state) => state.workspaces);
  const workspaceOf = React.useCallback(
    (container: ContainerKey) =>
      container === CHAT_CONTAINER
        ? undefined
        : workspaces.find((item) => item.id === container),
    [workspaces],
  );
  // Sidebar lists conversations for the active container; full list is still used for title lookups.
  const containerConversations = React.useMemo(
    () =>
      conversations.filter((item) =>
        activeContainer === CHAT_CONTAINER
          ? item.workspaceId == null
          : item.workspaceId === activeContainer,
      ),
    [activeContainer, conversations],
  );

  // Split layout: flatten visible groups' focused containers and their panes left-to-right.
  // Focused column follows the route; other columns use their pane's active tab.
  const groups = useContainerTabsStore((state) => state.groups);
  const openTabs = useContainerTabsStore((state) => state.openTabs);
  const panesRecord = useContainerTabsStore((state) => state.panes);
  const columns = React.useMemo(
    () => flattenColumns(groups, panesRecord, activeContainer),
    [groups, panesRecord, activeContainer],
  );
  // Orphan container tabs (not in any group) append to the global focused group's tab bar.
  const ghostTabs = React.useMemo(
    () => openTabs.filter((key) => !groups.some((group) => group.includes(key))),
    [openTabs, groups],
  );
  const focusedPaneIndex = useContainerTabsStore((state) => {
    const count = state.panes[state.activeTab]?.length ?? 1;
    return Math.max(0, Math.min(state.focusedPane[state.activeTab] ?? 0, count - 1));
  });

  const handleFocusPane = React.useCallback(
    (container: ContainerKey, index: number) => {
      const store = useContainerTabsStore.getState();
      const count = store.panes[container]?.length ?? 1;
      const current = Math.max(0, Math.min(store.focusedPane[container] ?? 0, count - 1));
      if (store.activeTab === container && current === index) return;
      const target = store.focusPane(container, index);
      setActiveId(target);
      navigate(target ? `/c/${target}` : "/");
    },
    [navigate, setActiveId],
  );

  React.useEffect(() => {
    const base = t("conversations.meta.title");
    document.title = activeConversation?.title ? `${activeConversation.title} - ${base}` : base;
    return () => {
      document.title = base;
    };
  }, [activeConversation?.title, t]);

  const handleSelect = React.useCallback(
    (id: string, messageId?: string) => {
      setActiveId(id);
      // Pass ?msg=<messageId> for search hits so the timeline scrolls to that message.
      const target = messageId ? `/c/${id}?msg=${messageId}` : `/c/${id}`;
      // Navigate even for the same conversation so query params update
      if (routeId !== id || messageId) {
        navigate(target);
      }
    },
    [navigate, routeId, setActiveId],
  );

  const handleAssistantChange = React.useCallback(
    async (assistantId: string) => {
      await api.post<{ status: string }>("settings/assistant", { assistantId });
      await refreshSettingsStore();
      setActiveId(null);
      if (routeId) {
        navigate("/", { replace: true });
      }
      refreshList();
    },
    [navigate, refreshList, routeId, setActiveId],
  );

  const handleTogglePinConversation = React.useCallback(
    async (conversationId: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/pin`);
      refreshList();
    },
    [refreshList],
  );

  const handleRegenerateConversationTitle = React.useCallback(
    async (conversationId: string) => {
      // R7-4: Cap title generation at 120s; ky timeout aborts the request and backend checks request.signal.
      await api.post<{ status: string }>(
        `conversations/${conversationId}/regenerate-title`,
        undefined,
        { timeout: 120_000 },
      );
      // Refresh only affects actively subscribed conversations (no-op otherwise)
      refreshConversation(conversationId);
      refreshList();
    },
    [refreshList],
  );

  const handleMoveConversation = React.useCallback(
    async (conversationId: string, assistantId: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/move`, { assistantId });
      if (conversationId === activeId) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId === conversationId) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleUpdateConversationTitle = React.useCallback(
    async (conversationId: string, title: string) => {
      await api.post<{ status: string }>(`conversations/${conversationId}/title`, { title });
      refreshList();
    },
    [refreshList],
  );

  const handleDeleteConversation = React.useCallback(
    async (conversationId: string) => {
      await api.delete<Record<string, never>>(`conversations/${conversationId}`, {
        parseJson: (raw) => (raw ? JSON.parse(raw) : {}),
      });
      evictConversations([conversationId]);
      useContainerTabsStore.getState().forgetConversation(conversationId);
      useEditingStore.getState().endEditMany([conversationId]);
      if (conversationId === activeId) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId === conversationId) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleDeleteConversations = React.useCallback(
    async (conversationIds: string[]) => {
      await api.post<{ status: string; deleted: number }>("conversations/batch-delete", {
        ids: conversationIds,
      });
      evictConversations(conversationIds);
      useEditingStore.getState().endEditMany(conversationIds);
      for (const id of conversationIds) useContainerTabsStore.getState().forgetConversation(id);
      if (activeId && conversationIds.includes(activeId)) {
        setActiveId(null);
        setHomeDraftId(createHomeDraftId());
        if (routeId && conversationIds.includes(routeId)) {
          navigate("/", { replace: true });
        }
      }
      refreshList();
    },
    [activeId, navigate, refreshList, routeId, setActiveId],
  );

  const handleCreateConversation = React.useCallback(() => {
    closePanel();
    setActiveId(null);
    setHomeDraftId(createHomeDraftId());

    if (routeId) {
      navigate("/");
    }
  }, [closePanel, navigate, routeId, setActiveId]);

  // Navigate to previous/next conversation in sidebar order (pinned first, then updatedAt desc).
  const switchConversation = (direction: -1 | 1) => {
    if (!activeId || containerConversations.length === 0) return;
    const index = containerConversations.findIndex((c) => c.id === activeId);
    if (index === -1) return;
    const target = containerConversations[index + direction];
    if (!target) return;
    setActiveId(target.id);
    navigate(`/c/${target.id}`);
  };

  // Rename conversation via custom Dialog instead of native prompt().
  const [renameOpen, setRenameOpen] = React.useState(false);
  const renameActiveConversation = () => {
    if (!activeId) return;
    if (!conversations.some((c) => c.id === activeId)) return;
    setRenameOpen(true);
  };

  // Wire shortcut events via ref updated each render so useEffect registers listeners once.
  const hotkeyHandlerRef = React.useRef<(action: HotkeyBusAction) => void>(() => {});
  hotkeyHandlerRef.current = (action: HotkeyBusAction) => {
    switch (action) {
      case "newConversation":
        handleCreateConversation();
        break;
      case "prevConversation":
        switchConversation(-1);
        break;
      case "nextConversation":
        switchConversation(1);
        break;
      case "renameConversation":
        renameActiveConversation();
        break;
      case "searchConversations":
        break;
    }
  };

  React.useEffect(() => {
    const actions: HotkeyBusAction[] = [
      "newConversation",
      "prevConversation",
      "nextConversation",
      "renameConversation",
    ];
    const offs = actions.map((action) =>
      onHotkeyAction(action, () => hotkeyHandlerRef.current(action)),
    );
    return () => offs.forEach((off) => off());
  }, []);

  const hasWorkbenchPanel = Boolean(panel);
  const workbenchPanelRef = React.useRef<PanelImperativeHandle | null>(null);
  // Remember last workbench width (% of group) across close/reopen.
  const workbenchWidthRef = React.useRef(WORKBENCH_DEFAULT_WIDTH_PCT);
  // Group panel group for top-level splits: equalize widths when adding a new group.
  const outerGroupRef = React.useRef<GroupImperativeHandle | null>(null);

  // Workbench open/close uses static percentage string constraints (avoiding v4 panel
  // re-registration) and explicit resize() calls, with width memory maintained by onResize.
  React.useEffect(() => {
    if (isMobile) return;

    const workbenchPanel = workbenchPanelRef.current;
    if (!workbenchPanel) return;

    if (panel) {
      workbenchPanel.resize(`${workbenchWidthRef.current}%`);
    } else {
      workbenchPanel.resize("0%");
    }
  }, [panel, isMobile]);

  // Equalize top-level split group widths when a new group is added and the user hasn't
  // manually resized the divider yet.
  const groupsCountRef = React.useRef(groups.length);
  React.useEffect(() => {
    if (isMobile) return;
    const grew = groups.length > groupsCountRef.current;
    groupsCountRef.current = groups.length;
    if (!grew || groups.length < 2) return;
    const group = outerGroupRef.current;
    if (!group) return;
    const layout = group.getLayout();
    const workbench = hasWorkbenchPanel ? Math.max(0, layout["workbench-panel"] ?? 0) : 0;
    const ids = groups.map((_, gi) => `group-panel-${gi}`);
    const sizes = ids.map((id) => layout[id] ?? NaN);
    const alreadyEqual = sizes.every(
      (size) => Number.isFinite(size) && Math.abs(size - sizes[0]!) < 0.5,
    );
    // Skip if any panel isn't registered yet; never write a partial layout.
    if (!sizes.every((size) => Number.isFinite(size))) return;
    if (!alreadyEqual) return;
    const share = (100 - workbench) / ids.length;
    group.setLayout(Object.fromEntries(ids.map((id) => [id, share])));
  }, [groups, isMobile, hasWorkbenchPanel]);

  // Global file drop attaches to the focused pane's draft.
  const focusedDraftKey = activeId ?? (isHomeRoute ? homeDraftId : null);
  const focusedDetailLoading = useConversationStore((state) => {
    if (!activeId) return false;
    const entry = state.entries[activeId];
    return (entry?.subscribing ?? false) && (entry?.detail ?? null) === null;
  });
  const focusedDetailError = useConversationStore((state) =>
    activeId ? (state.entries[activeId]?.error ?? null) : null,
  );

  // Determine which column already owns activeId so clicking a tab in an unfocused column
  // doesn't briefly flash that conversation in the previously focused column.
  const routeColumnOwner = React.useMemo(() => {
    if (!activeId) return null;
    return columns.find((column) => column.pane.tabs.includes(activeId)) ?? null;
  }, [activeId, columns]);

  const renderColumn = (column: PaneColumn) => {
    const focused = column.container === activeContainer && column.paneIndex === focusedPaneIndex;
    const routeOwned =
      routeColumnOwner === null ||
      (routeColumnOwner.container === column.container &&
        routeColumnOwner.paneIndex === column.paneIndex);
    return (
      <ConversationPaneView
        container={column.container}
        paneIndex={column.paneIndex}
        focused={focused}
        conversationId={focused && routeOwned ? activeId : column.pane.active}
        isHomeRoute={isHomeRoute}
        homeDraftId={homeDraftId}
        setHomeDraftId={setHomeDraftId}
        setActiveId={setActiveId}
        navigate={navigate}
        refreshList={refreshList}
        settings={settings}
        conversations={conversations}
        activeWorkspace={workspaceOf(column.container)}
        currentAssistantId={currentAssistantId}
        currentAssistant={currentAssistant}
        onRenameConversation={handleUpdateConversationTitle}
        onFocusPane={handleFocusPane}
      />
    );
  };

  return (
    <div className="flex h-svh flex-col overflow-hidden bg-background">
      {/* Top titlebar band on the canvas (drag region + window controls, exempt from settings modal pointer-events lock). */}
      <div
        data-app-titlebar=""
        {...windowDragRegionProps()}
        className="flex h-[var(--app-band-h)] shrink-0 select-none items-start"
      >
        {/* Shared coordinates with settings/image pages: brand px-4 pt-1, window controls mt-1.5 mr-2. */}
        <SidebarBrandRow className="ml-4 mt-1" />
        <WindowControlsBar className="ml-auto mt-1.5 mr-2" />
      </div>
      <SidebarProvider defaultOpen className="relative min-h-0 flex-1 overflow-hidden">
        <GlobalDropZone
          draftKey={focusedDraftKey}
          disabled={focusedDetailLoading || Boolean(focusedDetailError)}
        />
        <RenameConversationDialog
          open={renameOpen}
          onOpenChange={setRenameOpen}
          currentTitle={conversations.find((c) => c.id === activeId)?.title ?? ""}
          onConfirm={(nextTitle) => {
            if (!activeId) return;
            void handleUpdateConversationTitle(activeId, nextTitle);
          }}
        />
        <ConversationSidebar
          conversations={containerConversations}
          activeId={activeId}
          loading={loading}
          error={error}
          hasMore={hasMore}
          loadMore={loadMore}
          userName={
            settings?.displaySetting.userNickname?.trim() || t("conversations.user.default_name")
          }
          userAvatar={settings?.displaySetting.userAvatar}
          assistants={assistants}
          assistantTags={settings?.assistantTags ?? []}
          currentAssistantId={currentAssistantId}
          onSelect={handleSelect}
          onAssistantChange={handleAssistantChange}
          onPin={handleTogglePinConversation}
          onRegenerateTitle={handleRegenerateConversationTitle}
          onMoveToAssistant={handleMoveConversation}
          onUpdateTitle={handleUpdateConversationTitle}
          onDelete={handleDeleteConversation}
          onDeleteMany={handleDeleteConversations}
          onCreateConversation={handleCreateConversation}
          webAuthEnabled={settings?.webServerJwtEnabled === true}
        />
        <SidebarInset className="flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent pr-2 pb-2 pl-2">
          {/* Brand row and window controls live in the top band; main card only here. */}
          {/* Content column: tinted wrapper with top-level tab strip and rounded surface-200 panel below.
              In split mode, each group renders its own wrapper + tab strip + panel separated by canvas gap. */}
          {groups.length === 1 || isMobile ? (
            <div className="relative isolate flex min-h-0 flex-1 flex-col rounded-[18px] bg-[var(--ds-on-surface)] pt-[2px]">
              {/* Container tab bar: z-[3] sits above panel's elevation-100 outer ring so the active tab joins seamlessly. */}
              <div className="relative z-[3] flex h-[31px] shrink-0 items-end gap-1 px-1">
                <CollapsedSidebarTrigger />
                <div className="relative flex h-full min-w-0 flex-1 items-end">
                  <ContainerTabBar
                    group={groups[0] ?? [CHAT_CONTAINER]}
                    groupIndex={0}
                    ghostTabs={ghostTabs}
                    headerTrailing={<ContainerPlusMenu />}
                  />
                </div>
              </div>
              {/* Rounded surface-200 content panel containing 1..MAX_PANES conversation columns + optional workbench. */}
              <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[16px] rounded-b-[18px] bg-[var(--ds-surface-200)] shadow-[var(--ds-elevation-100)]">
                {!isMobile ? (
                  <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
                    {columns.map((column, index) => (
                      <React.Fragment key={`${column.container}:${column.paneIndex}`}>
                        {index > 0 ? <ResizableHandle /> : null}
                        <ResizablePanel
                          id={`conversation-column-${column.container}-${column.paneIndex}`}
                          minSize="18%"
                          className="flex min-h-0 flex-col"
                        >
                          {renderColumn(column)}
                        </ResizablePanel>
                      </React.Fragment>
                    ))}
                    <ResizableHandle
                      withHandle
                      className={cn(!hasWorkbenchPanel && "pointer-events-none opacity-0")}
                    />
                    <ResizablePanel
                      id="workbench-panel"
                      defaultSize="0%"
                      minSize={`${WORKBENCH_MIN_WIDTH_PCT}%`}
                      maxSize="60%"
                      collapsible
                      collapsedSize="0%"
                      panelRef={workbenchPanelRef}
                      onResize={(size) => {
                        // Only remember non-zero widths so collapsed state doesn't overwrite user preference.
                        if (size.asPercentage >= WORKBENCH_MIN_WIDTH_PCT) {
                          workbenchWidthRef.current = size.asPercentage;
                        }
                      }}
                      className="flex min-h-0 flex-col"
                    >
                      {panel ? (
                        <WorkbenchHost panel={panel} onClose={closePanel} className="border-l-0" />
                      ) : null}
                    </ResizablePanel>
                  </ResizablePanelGroup>
                ) : (
                  // Single-column on narrow viewports: render only the focused column (others preserved).
                  renderColumn(
                    columns.find(
                      (column) =>
                        column.container === activeContainer && column.paneIndex === focusedPaneIndex,
                    ) ?? columns[0]!,
                  )
                )}

                {isMobile && panel ? (
                  <Drawer
                    open={hasWorkbenchPanel}
                    onOpenChange={(open) => {
                      if (!open) {
                        closePanel();
                      }
                    }}
                    direction="bottom"
                  >
                    <DrawerContent className="h-[85vh] max-h-[85vh]">
                      <WorkbenchHost panel={panel} onClose={closePanel} className="border-l-0" />
                    </DrawerContent>
                  </Drawer>
                ) : null}
              </div>
            </div>
          ) : (
            // Multi-group split layout: each group has its own tab strip + panel; workbench resizes alongside groups.
            <ResizablePanelGroup orientation="horizontal" className="relative isolate flex min-h-0 flex-1" groupRef={outerGroupRef}>
              {groups.map((group, groupIndex) => {
                const focus = group.includes(activeContainer) ? activeContainer : group[0]!;
                const groupColumns = columns.filter((column) => column.container === focus);
                return (
                  // Key panel id by index (not focused container) so switching tabs doesn't reset panel width.
                  <React.Fragment key={groupIndex}>
                    {groupIndex > 0 ? (
                      <ResizableHandle className="w-1.5 bg-transparent after:w-1.5" />
                    ) : null}
                    <ResizablePanel
                      id={`group-panel-${groupIndex}`}
                      minSize="18%"
                      className="flex min-h-0 flex-col"
                    >
                      <div className="relative isolate flex min-h-0 flex-1 flex-col rounded-[18px] bg-[var(--ds-on-surface)] pt-[2px]">
                        {/* z-[3] sits above panel outer ring so the active tab joins seamlessly */}
                        <div className="relative z-[3] flex h-[31px] shrink-0 items-end gap-1 px-1">
                          <div className="relative flex h-full min-w-0 flex-1 items-end">
                            <ContainerTabBar
                              group={group}
                              groupIndex={groupIndex}
                              ghostTabs={group.includes(activeContainer) ? ghostTabs : []}
                              headerTrailing={group.includes(activeContainer) ? <ContainerPlusMenu /> : null}
                            />
                          </div>
                        </div>
                        <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-t-[16px] rounded-b-[18px] bg-[var(--ds-surface-200)] shadow-[var(--ds-elevation-100)]">
                          <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
                            {groupColumns.map((column, index) => (
                              <React.Fragment key={`${column.container}:${column.paneIndex}`}>
                                {index > 0 ? <ResizableHandle /> : null}
                                <ResizablePanel
                                  id={`conversation-column-${column.container}-${column.paneIndex}`}
                                  minSize="18%"
                                  className="flex min-h-0 flex-col"
                                >
                                  {renderColumn(column)}
                                </ResizablePanel>
                              </React.Fragment>
                            ))}
                          </ResizablePanelGroup>
                        </div>
                      </div>
                    </ResizablePanel>
                  </React.Fragment>
                );
              })}
              <ResizableHandle
                withHandle
                className={cn("w-1.5 bg-transparent after:w-1.5", !hasWorkbenchPanel && "pointer-events-none opacity-0")}
              />
              <ResizablePanel
                id="workbench-panel"
                defaultSize="0%"
                minSize={`${WORKBENCH_MIN_WIDTH_PCT}%`}
                maxSize="60%"
                collapsible
                collapsedSize="0%"
                panelRef={workbenchPanelRef}
                onResize={(size) => {
                  // Only remember non-zero widths so collapsed state doesn't overwrite user preference.
                  if (size.asPercentage >= WORKBENCH_MIN_WIDTH_PCT) {
                    workbenchWidthRef.current = size.asPercentage;
                  }
                }}
                className="flex min-h-0 flex-col"
              >
                {panel ? (
                  <WorkbenchHost panel={panel} onClose={closePanel} className="border-l-0" />
                ) : null}
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </SidebarInset>
        </SidebarProvider>
    </div>
  );
}
