import * as React from "react";
import i18n from "~/i18n";

import api from "~/services/api";
import { onAppEvent } from "~/services/app-events";
import { mergeConversationList, refreshConversationList, sortConversationList } from "~/lib/conversation-list-ops";
import {
  onConversationSummaryChange,
  type ConversationSummaryUpdate,
} from "~/stores/conversation-stream";
import type { ConversationListDto, PagedResult } from "~/types";

// ===== Conversation List Cache (stale-while-revalidate) =====
// Renders the last known list immediately on mount/assistant switch without a loading flash,
// then silently reconciles with the server. Also persists a first-page localStorage mirror
// for the last active assistant to seed cold starts.
interface ListCacheEntry {
  items: ConversationListDto[];
  hasMore: boolean;
  nextOffset: number | null;
}

const LIST_MIRROR_KEY = "rikkahub.conversation-list.mirror.v1";
const LIST_MIRROR_MAX_ITEMS = 50;

const listCache = new Map<string, ListCacheEntry>();

const keyOf = (assistantId: string | null) => assistantId ?? "";

function readListCache(assistantId: string | null): ListCacheEntry | undefined {
  return listCache.get(keyOf(assistantId));
}

/** Write-through cache update; pagination fields are optional and reuse previous values. */
function rememberList(
  assistantId: string | null,
  items: ConversationListDto[],
  pagination?: { hasMore: boolean; nextOffset: number | null },
): void {
  const key = keyOf(assistantId);
  const previous = listCache.get(key);
  const entry: ListCacheEntry = {
    items,
    hasMore: pagination ? pagination.hasMore : (previous?.hasMore ?? false),
    nextOffset: pagination ? pagination.nextOffset : (previous?.nextOffset ?? null),
  };
  listCache.set(key, entry);
  persistListMirror(assistantId, entry);
}

function persistListMirror(assistantId: string | null, entry: ListCacheEntry): void {
  if (typeof localStorage === "undefined") return;
  try {
    // Truncate to first-page size and align pagination cursor for cold-start mirror.
    const truncated = entry.items.length > LIST_MIRROR_MAX_ITEMS;
    localStorage.setItem(
      LIST_MIRROR_KEY,
      JSON.stringify({
        assistantId,
        items: truncated ? entry.items.slice(0, LIST_MIRROR_MAX_ITEMS) : entry.items,
        hasMore: truncated ? true : entry.hasMore,
        nextOffset: truncated ? LIST_MIRROR_MAX_ITEMS : entry.nextOffset,
      }),
    );
  } catch {
    // Best-effort cache: ignore quota/private-mode storage errors.
  }
}

// Hydrate in-memory cache from localStorage mirror on module load.
(function hydrateListCacheFromMirror() {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(LIST_MIRROR_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return;
    const mirror = parsed as {
      assistantId?: string | null;
      items?: ConversationListDto[];
      hasMore?: boolean;
      nextOffset?: number | null;
    };
    if (!Array.isArray(mirror.items) || mirror.items.length === 0) return;
    listCache.set(keyOf(mirror.assistantId ?? null), {
      items: mirror.items,
      hasMore: mirror.hasMore === true,
      nextOffset: typeof mirror.nextOffset === "number" ? mirror.nextOffset : null,
    });
  } catch {
    // Ignore corrupted mirror; rebuilt on first successful fetch.
  }
})();

export interface UseConversationListOptions {
  currentAssistantId: string | null;
  routeId?: string | null;
  autoSelectFirst?: boolean;
  pageSize?: number;
  maxRefreshLimit?: number;
}

export interface UseConversationListResult {
  conversations: ConversationListDto[];
  activeId: string | null;
  setActiveId: React.Dispatch<React.SetStateAction<string | null>>;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  refreshList: () => void;
}

export function useConversationList({
  currentAssistantId,
  routeId = null,
  autoSelectFirst = true,
  pageSize = 30,
  maxRefreshLimit = 100,
}: UseConversationListOptions): UseConversationListResult {
  // Seed from cache on mount for instant first-frame render, then reconcile silently.
  const [conversations, setConversations] = React.useState<ConversationListDto[]>(
    () => readListCache(currentAssistantId)?.items ?? [],
  );
  const [activeId, setActiveId] = React.useState<string | null>(() => {
    if (routeId) return routeId;
    if (!autoSelectFirst) return null;
    // Mirror autoSelectFirst on the first frame using cached items.
    return readListCache(currentAssistantId)?.items[0]?.id ?? null;
  });
  const [loading, setLoading] = React.useState(
    () => (readListCache(currentAssistantId)?.items.length ?? 0) === 0,
  );
  const [error, setError] = React.useState<string | null>(null);
  const [hasMore, setHasMore] = React.useState(
    () => readListCache(currentAssistantId)?.hasMore ?? false,
  );
  const [refreshToken, setRefreshToken] = React.useState(0);
  const nextOffsetRef = React.useRef<number | null>(
    readListCache(currentAssistantId)?.nextOffset ?? 0,
  );
  const currentAssistantIdRef = React.useRef<string | null>(currentAssistantId);
  const conversationsRef = React.useRef<ConversationListDto[]>([]);
  // Initialize with current assistantId so initial mount doesn't trigger an assistantChanged reset.
  const previousAssistantIdRef = React.useRef<string | null>(currentAssistantId);
  const refreshTimerRef = React.useRef<number | null>(null);
  const listRequestEpochRef = React.useRef(0);
  const loadMoreInFlightRef = React.useRef(false);

  // FE-P1-3: Pure sort/merge/refresh ops live in lib/conversation-list-ops.ts;
  // keep useCallback wrappers here for stable call sites.
  const sortConversations = React.useCallback(
    (items: ConversationListDto[]) => sortConversationList(items),
    [],
  );

  const mergeConversations = React.useCallback(
    (base: ConversationListDto[], incoming: ConversationListDto[]) => mergeConversationList(base, incoming),
    [],
  );

  const refreshConversations = React.useCallback(
    (previous: ConversationListDto[], incoming: ConversationListDto[], replaceCount: number) =>
      refreshConversationList(previous, incoming, replaceCount),
    [],
  );

  const refreshList = React.useCallback(() => {
    setRefreshToken((token) => token + 1);
  }, []);

  const scheduleListRefresh = React.useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      refreshList();
    }, 250);
  }, [refreshList]);

  const updateConversationSummary = React.useCallback(
    (update: ConversationSummaryUpdate) => {
      setConversations((prev) => {
        const next = sortConversations(
          prev.map((item) =>
            item.id === update.id
              ? {
                  ...item,
                  title: update.title,
                  isPinned: update.isPinned,
                  createAt: update.createAt,
                  updateAt: update.updateAt,
                  isGenerating: update.isGenerating,
                }
              : item,
          ),
        );
        // Write cache inside updater: idempotent and StrictMode-safe.
        rememberList(currentAssistantIdRef.current, next);
        return next;
      });
    },
    [sortConversations],
  );

  React.useEffect(() => {
    currentAssistantIdRef.current = currentAssistantId;
  }, [currentAssistantId]);

  React.useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  React.useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  React.useEffect(
    // List invalidation uses the shared /api/events channel (see services/app-events.ts)
    () =>
      onAppEvent("invalidate", (data) => {
        if (data.assistantId !== currentAssistantIdRef.current) return;
        scheduleListRefresh();
      }),
    [scheduleListRefresh],
  );

  React.useEffect(
    // Metadata bridge: conversation-stream pushes only display-field changes (generating/title/pinned),
    // filtering out content deltas so the list doesn't re-sort at 30Hz during streaming.
    () => onConversationSummaryChange(updateConversationSummary),
    [updateConversationSummary],
  );

  React.useEffect(() => {
    let active = true;
    const assistantChanged = previousAssistantIdRef.current !== currentAssistantId;
    previousAssistantIdRef.current = currentAssistantId;

    // On assistant switch, seed from cache if available and reconcile silently;
    // otherwise clear and show loading state.
    if (assistantChanged) {
      const cached = readListCache(currentAssistantId);
      if (cached && cached.items.length > 0) {
        setConversations(cached.items);
        // Update ref immediately so loadedCount below sees the seeded length in this effect.
        conversationsRef.current = cached.items;
        nextOffsetRef.current = cached.nextOffset;
        setHasMore(cached.hasMore);
        setLoading(false);
      } else {
        setConversations([]);
        conversationsRef.current = [];
        nextOffsetRef.current = 0;
        setHasMore(false);
      }
    }

    const loadedCount = conversationsRef.current.length;
    const limit = Math.min(Math.max(pageSize, loadedCount), maxRefreshLimit);
    const requestEpoch = ++listRequestEpochRef.current;

    if (loadedCount === 0) {
      setLoading(true);
    }

    setError(null);

    api
      .get<PagedResult<ConversationListDto>>("conversations/paged", {
        searchParams: { offset: 0, limit },
      })
      .then((data) => {
        if (!active || requestEpoch !== listRequestEpochRef.current) return;

        // Refresh cursor never regresses: capped refresh may return a nextOffset behind local
        // loaded items. Still set null when server says hasMore=false; if cursor was null while
        // server says hasMore=true, resume from loaded length.
        const cursor = !data.hasMore
          ? null
          : Math.max(data.nextOffset ?? 0, nextOffsetRef.current ?? conversationsRef.current.length);
        const pagination = { hasMore: data.hasMore, nextOffset: cursor };
        if (loadedCount === 0) {
          const sorted = sortConversations(data.items);
          rememberList(currentAssistantId, sorted, pagination);
          setConversations(sorted);
        } else {
          setConversations((prev) => {
            const next = refreshConversations(prev, data.items, limit);
            rememberList(currentAssistantId, next, pagination);
            return next;
          });
        }
        nextOffsetRef.current = cursor;
        setHasMore(data.hasMore);

        if (routeId) {
          setActiveId(routeId);
          return;
        }

        setActiveId((current) => {
          if (current && data.items.some((item) => item.id === current)) {
            return current;
          }
          return autoSelectFirst ? (data.items[0]?.id ?? null) : null;
        });
      })
      .catch((err: Error) => {
        if (!active || requestEpoch !== listRequestEpochRef.current) return;
        setError(err.message || i18n.t("common:errors.load_conversations_failed"));
      })
      .finally(() => {
        if (!active || requestEpoch !== listRequestEpochRef.current) return;
        setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [
    autoSelectFirst,
    currentAssistantId,
    maxRefreshLimit,
    pageSize,
    refreshConversations,
    refreshToken,
    routeId,
    sortConversations,
  ]);

  const loadMore = React.useCallback(() => {
    const offset = nextOffsetRef.current;
    // In-flight deduplication centralized here so infinite-scroll-area stays stateless.
    if (offset === null || loadMoreInFlightRef.current) return;
    loadMoreInFlightRef.current = true;

    const requestEpoch = listRequestEpochRef.current;

    api
      .get<PagedResult<ConversationListDto>>("conversations/paged", {
        searchParams: { offset, limit: pageSize },
      })
      .then((data) => {
        // Discard stale response if a concurrent refresh reset the cursor; finally clears in-flight
        // flag so the next scroll check retries with the updated cursor.
        if (requestEpoch !== listRequestEpochRef.current) return;

        const pagination = { hasMore: data.hasMore, nextOffset: data.nextOffset ?? null };
        setConversations((prev) => {
          const next = mergeConversations(prev, data.items);
          rememberList(currentAssistantIdRef.current, next, pagination);
          return next;
        });
        nextOffsetRef.current = data.nextOffset ?? null;
        setHasMore(data.hasMore);
      })
      .catch(() => {
        // Keep cursor and hasMore intact on transient failure so older conversations aren't hidden
        // and the next scroll retries naturally.
      })
      .finally(() => {
        loadMoreInFlightRef.current = false;
      });
  }, [mergeConversations, pageSize]);

  React.useEffect(() => {
    if (!routeId) return;
    setActiveId(routeId);
  }, [routeId]);

  React.useEffect(() => {
    if (routeId || autoSelectFirst) return;
    setActiveId(null);
  }, [autoSelectFirst, routeId]);

  return {
    conversations,
    activeId,
    setActiveId,
    loading,
    error,
    hasMore,
    loadMore,
    refreshList,
  };
}
