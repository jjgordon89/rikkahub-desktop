// api/handlers/conversations.ts — Conversation routes (stream, batch-delete, list/pagination/search, per-conversation subroutes)
// Rule: moved verbatim from server.ts routeApi(); generation orchestration (generateAnswer, etc.) remains imported.

import type { Conversation, ConversationSnapshotEventDto, ConversationSnapshotMetaEventDto, EngineStatusEventDto, JsonValue, MessageNode, MessagePart } from "../../foundation/types";
import type { ConversationListDto, ConversationNodesPageDto, MessageSearchResultDto, PagedResult } from "../../foundation/types";
import { applyPlaceholders, id, message, textFromParts } from "../../foundation/utils";
import { CodedError } from "../../foundation/errors";
import { state } from "../../persistence/json-store";
import {
  getConversation,
  persistConversation,
  toListDto,
  toMessageNodeDtos,
  truncateConversationForRegenerate,
} from "../../conversations";
import { getConversationsDb } from "../../conversations";
import { checkoutConversation, registerConversation, releaseConversation } from "../../conversations/working-set";
import { searchMessageFts } from "../../conversations/fts";
import { listConversationMetas, pagedConversationMetas } from "../../conversations/read-queries";
import { applyInputRegexTransformParts } from "../../assistants/index";
import { findModel } from "../../model-providers/index";
import { error, json, readJson } from "../request";
import { conversationNegotiationToken } from "../snapshot-negotiation";
import { nodeStamp, SNAPSHOT_NODE_WINDOW, toSnapshotConversationDto } from "../snapshot-window";
import {
  broadcastConversation,
  broadcastEngineStatus,
  broadcastList,
  broadcastNodeUpdate,
  conversationClients,
  openSse,
} from "../sse";
import { bumpAnalyticsMsgCount } from "../../app-config/analytics";
import { DEFAULT_TRANSLATION_PROMPT } from "../../app-config/prompts";
import { attachOcrToImageParts, compressConversation, conversationModelIdFor, englishLanguageName, fetchAuxiliaryText, generateTitleForConversation, isQwenMtModel, markOcrPendingParts, modelExists, resolveFastModelId } from "../../conversations/auxiliary";
import { compactEngineConversation, dispatchMessageQueue, generateAnswer, resolveEngineForConversation } from "../../conversations/orchestrator";
import { deleteConversationsById, ensureConversation, findAssistant, finishInterruptedPendingToolsInConversation, hasPendingToolApproval } from "../../conversations/helpers";
import { forkConversationTitle } from "../../conversations/fork-title";
import { editQueuedMessage, enqueueMessage, holdMessageQueue, pauseMessageQueue, releaseMessageQueueHold, removeQueuedMessage, resumeMessageQueue, waitForQueuedReply } from "../../conversations/message-queue";
import { pushSteeringMessage, removeSteeringMessage } from "../../conversations/steering-channel";
import { abortGeneration, awaitingApproval, compressing, generating } from "../../conversations/generation-state";
import { getWorkspace } from "../../workspace";
import { resolveToolApproval } from "../../inference-engine/approval-gate";
import { finishToolParts, stripLoadingPlaceholder } from "../../inference-engine/parts";

export async function handleConversationRoutes(request: Request, url: URL, path: string): Promise<Response | null> {
  // List invalidation events are merged into /api/events (invalidate event); conversation detail stream stays a dedicated endpoint
  // (conversations/<id>/stream) — rebuilt on switch, taking no extra persistent budget.
  if (path === "conversations/batch-delete" && request.method === "POST") {
    const body = await readJson<{ ids?: string[] }>(request);
    const ids = new Set((body.ids ?? []).map(String).filter(Boolean));
    if (ids.size === 0) return error("No conversations selected", 400);
    deleteConversationsById(ids);
    return json({ status: "deleted", deleted: ids.size });
  }

  // DB-first Batch 1: list reads query live DB metadata directly;
  // during streaming, updateAt lags by at most 200ms (dirty throttle), imperceptible in lists.
  // Falls back to empty list if DB is unavailable (consistent with search endpoint).
  //
  if (path === "conversations" && request.method === "GET") {
    const db = getConversationsDb();
    const metas = db ? listConversationMetas(db, state.settings.assistantId) : [];
    // Sidebar green dot lights up during generation or compaction (compaction is also busy);
    // detail/snapshot isGenerating excludes compaction (that drives the Stop Generation button).
    //
    return json(metas.map((item) => toListDto(item, generating.has(item.id) || compressing.has(item.id))));
  }
  // Family J (Topic 2): sorting + pagination run in SQL (composite index scan, O(page size)) instead of loading all
  // metadata into JS — decouples refresh cost from total conversation count.
  // Legacy query filter param was dead code (frontend uses conversations/search FTS) and removed.
  // offset/limit are clamped to non-negative integers at the API boundary.
  //
  if (path === "conversations/paged" && request.method === "GET") {
    const rawOffset = Number(url.searchParams.get("offset") ?? "0");
    const rawLimit = Number(url.searchParams.get("limit") ?? "20");
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 20;
    const db = getConversationsDb();
    const { items, total } = db
      ? pagedConversationMetas(db, state.settings.assistantId, offset, limit)
      : { items: [], total: 0 };
    const paged: PagedResult<ConversationListDto> = {
      items: items.map((item) => toListDto(item, generating.has(item.id) || compressing.has(item.id))),
      nextOffset: offset + limit < total ? offset + limit : null,
      hasMore: offset + limit < total,
    };
    return json(paged);
  }
  if (path === "conversations/search" && request.method === "GET") {
    // P1-2: FTS5 trigram index query (replaces linear in-memory scan; see conversations/fts.ts).
    // In-memory state leads DB by up to 200ms during streaming (dirty throttle), which is acceptable for search.
    //
    const queryText = (url.searchParams.get("query") ?? "").trim();
    const db = getConversationsDb();
    if (!queryText || !db) return json([]);
    // DB-first Batch 1: title/updateAt join uses live DB metadata instead of in-memory map
    const byId = new Map(listConversationMetas(db, state.settings.assistantId).map((meta) => [meta.id, meta]));
    const results = searchMessageFts(db, queryText)
      .flatMap((hit): MessageSearchResultDto[] => {
        const conversation = byId.get(hit.conversationId);
        // Filter by current assistant (contract unchanged); defensively skip stale hits from deleted conversations
        if (!conversation || conversation.assistantId !== state.settings.assistantId) return [];
        return [{ nodeId: hit.nodeId, messageId: hit.messageId, conversationId: hit.conversationId, title: conversation.title, updateAt: conversation.updateAt, snippet: hit.snippet }];
      })
      .sort((a, b) => b.updateAt - a.updateAt);
    return json(results);
  }

  const conversationStream = path.match(/^conversations\/([^/]+)\/stream$/);
  if (conversationStream) {
    const conversation = getConversation(conversationStream[1]);
    if (!conversation) return error("Conversation not found", 404);
    // I-1 (Topic 2) snapshot negotiation: if client's cached token matches current token, send lightweight
    // snapshot_meta (client reuses cache) instead of re-sending large conversations; otherwise send full snapshot.
    //
    const clientToken = new URL(request.url).searchParams.get("token");
    const currentToken = conversationNegotiationToken(conversation);
    const initialFrame: [string, JsonValue | object] =
      clientToken && clientToken === currentToken
        ? ["snapshot_meta", { type: "snapshot_meta", seq: Date.now(), conversationId: conversation.id, updateAt: conversation.updateAt, isGenerating: generating.has(conversation.id), negotiationToken: currentToken, serverTime: Date.now() } satisfies ConversationSnapshotMetaEventDto]
        : ["snapshot", { type: "snapshot", seq: Date.now(), conversation: toSnapshotConversationDto(conversation, generating.has(conversation.id)), serverTime: Date.now(), negotiationToken: currentToken } satisfies ConversationSnapshotEventDto];
    // engine-status frames are transient (reset on reconnect); replay active compaction status on connect
    // (including startedAt so the elapsed timer stays continuous across page switches/reconnects).
    //
    const compressStartedAt = compressing.get(conversation.id);
    // Domain 4-1: same for awaitingApproval — replay amber status frame on connect so sidebar/tab
    // indicator and wait timer survive reconnects. Checked independently of compaction.
    //
    const pendingApproval = awaitingApproval.get(conversation.id);
    const statusFrames: [string, JsonValue | object][] = [];
    if (compressStartedAt) {
      statusFrames.push(["engine-status", { busy: true, phase: "compacting", startedAt: compressStartedAt } satisfies EngineStatusEventDto]);
    }
    if (pendingApproval) {
      statusFrames.push(["engine-status", {
        busy: true,
        phase: "awaiting_approval",
        startedAt: pendingApproval.startedAt,
        ...(pendingApproval.toolName ? { toolName: pendingApproval.toolName } : {}),
        ...(pendingApproval.summary ? { summary: pendingApproval.summary } : {}),
      } satisfies EngineStatusEventDto]);
    }
    const initialFrames: [string, JsonValue | object][] = [initialFrame, ...statusFrames];
    return openSse(
      () => initialFrames,
      (controller) => {
        const set = conversationClients.get(conversation.id) ?? new Set<ReadableStreamDefaultController<Uint8Array>>();
        set.add(controller);
        conversationClients.set(conversation.id, set);
        return () => set.delete(controller);
      },
    );
  }

  const conversationRoute = path.match(/^conversations\/([^/]+)(?:\/(.*))?$/);
  if (conversationRoute) {
    const conversationId = conversationRoute[1];
    const sub = conversationRoute[2] ?? "";

    if (!sub && request.method === "DELETE") {
      deleteConversationsById(new Set([conversationId]));
      return new Response(null, { status: 204 });
    }
    // Read messages POST body before ensureConversation: workspace binding is a creation-time attribute
    // applied on first message. Validate workspace exists before binding to avoid dangling refs.
    //
    let messagesBody: { parts?: JsonValue[]; workspaceId?: string } | null = null;
    if (sub === "messages" && request.method === "POST") {
      messagesBody = await readJson<{ parts?: JsonValue[]; workspaceId?: string }>(request);
      if (messagesBody.workspaceId && !getWorkspace(String(messagesBody.workspaceId))) {
        return error("Workspace not found", 404);
      }
    }
    const conversation = (sub === "messages" || sub === "system-prompt") && request.method === "POST"
      ? ensureConversation(conversationId, messagesBody?.workspaceId ? { workspaceId: String(messagesBody.workspaceId) } : undefined)
      : getConversation(conversationId);
    if (!conversation) return error("Conversation not found", 404);
    // DB-first: hold working-set ref across subroute block so long awaits (translate/OCR) cannot be swept
    // (preventing duplicate instances and lost concurrent edits). Paired with try/finally.
    checkoutConversation(conversation.id);
    try { // Keep original indentation (minimal diff), paired with } finally

    // I-2: REST detail stays full (needed by export/share/polling) with stamp manifest for windowed merging.
    //
    if (!sub && request.method === "GET") return json(toSnapshotConversationDto(conversation, generating.has(conversation.id), Infinity));
    // I-2 (Topic 2): upward pagination slice for windowed snapshots. before/beforeId guard against drift
    // (409 if node moved/deleted, prompting client resync). Returns [max(0, before-limit), before).
    //
    if (sub === "nodes" && request.method === "GET") {
      const before = Number(url.searchParams.get("before") ?? "");
      const beforeId = url.searchParams.get("beforeId") ?? "";
      const rawLimit = Number(url.searchParams.get("limit") ?? "");
      const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : SNAPSHOT_NODE_WINDOW;
      if (!Number.isInteger(before) || before <= 0 || conversation.messages[before]?.id !== beforeId) {
        return error("Node window out of sync", 409);
      }
      const from = Math.max(0, before - limit);
      const slice = conversation.messages.slice(from, before);
      const page: ConversationNodesPageDto = {
        nodes: toMessageNodeDtos(slice),
        stamps: slice.map(nodeStamp),
        offset: from,
        updateAt: conversation.updateAt,
      };
      return json(page);
    }
    if (sub === "messages" && request.method === "POST") {
      // Compaction exclusion: compressConversation overwrites conversation.messages with its starting snapshot,
      // which would swallow writes made during compaction. Reject send/regenerate/edit with 409
      // compress_in_progress (auxiliary persist guard is the second layer).
      //
      if (compressing.has(conversation.id)) {
        return error("Compaction is already in progress, please wait", 409, "compress_in_progress");
      }
      const body = messagesBody ?? {};
      const assistant = findAssistant(conversation.assistantId);
      const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
      const processedParts = applyInputRegexTransformParts((body.parts ?? []) as MessagePart[], assistant);
      // StartOrSteer (aligned with Codex start_or_steer_turn): server decides busy vs idle; frontend just submits.
      // Previously frontend picked endpoints from lagged SSE isGenerating, accidentally aborting its own active stream.
      //
      if (generating.has(conversation.id)) {
        // Busy: enqueue into FIFO (source of truth for edit/cancel/order) + push to steering channel
        // for injection at the next model boundary; if no boundary occurs, it stays queued for post-turn dispatch.
        //
        // Message is not persisted until injected/dispatched; active stream is not aborted.
        const item = enqueueMessage(conversation.id, processedParts);
        pushSteeringMessage(conversation.id, item.id, processedParts);
        broadcastConversation(conversation);
        return json({ status: "queued", queued: true, id: item.id }, { status: 202 });
      }
      // Idle: persist user message and start generation. Mark any leftover pending tools on previous ASSISTANT
      // as cancelled so model replay sees denied instead of empty output (matches Android commit 05c12488).
      //
      finishInterruptedPendingToolsInConversation(conversation);
      // Sending a new message signals intent to continue: release any interrupt hold so queue resumes after turn.
      releaseMessageQueueHold(conversation.id);
      const userMessage = message("USER", markOcrPendingParts(processedParts, picked.model));
      bumpAnalyticsMsgCount();
      const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
      conversation.messages.push(userNode);
      conversation.chatSuggestions = [];
      conversation.updateAt = Date.now();
      if (!conversation.title) conversation.title = "New Conversation";
      persistConversation(conversation);
      broadcastConversation(conversation);
      void (async () => {
        // R2-2: continuation holds its own ref — route checkout releases on 202, and slow OCR (>60s)
        // could otherwise let sweep evict the instance, causing split-brain writes.
        //
        //
        //
        checkoutConversation(conversation.id);
        try {
          userMessage.parts = await attachOcrToImageParts(userMessage.parts, picked.model);
          // Batch 6 G1: conversation may have been deleted/replaced during long await — identity check
          // prevents unconditional upsert from resurrecting deleted conversations or overwriting imported ones.
          //
          if (getConversation(conversation.id) !== conversation) return;
          conversation.updateAt = Date.now();
          persistConversation(conversation);
          broadcastNodeUpdate(conversation, userNode);
          // generateAnswer acquires its own ref synchronously; its abort-previous invariant handles concurrent OCR triggers.
          //
          void generateAnswer(conversation);
        } finally {
          releaseConversation(conversation.id);
        }
      })();
      return json({ status: "accepted", queued: false }, { status: 202 });
    }
    if (sub === "pin" && request.method === "POST") {
      conversation.isPinned = !conversation.isPinned;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "title" && request.method === "POST") {
      const body = await readJson<{ title: string }>(request);
      conversation.title = body.title?.trim() || conversation.title;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "move" && request.method === "POST") {
      const body = await readJson<{ assistantId: string }>(request);
      conversation.assistantId = body.assistantId;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "system-prompt" && request.method === "POST") {
      const body = await readJson<{ systemPrompt?: string }>(request);
      conversation.systemPrompt = String(body.systemPrompt ?? "").trim() || null;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "injections" && request.method === "POST") {
      // Topic 9: per-conversation injection/lorebook binding (frontend only calls when assistant allows it;
      // backend stores without strict gate and only consumes when enabled).
      const body = await readJson<{ modeInjectionIds?: unknown; lorebookIds?: unknown }>(request);
      const toIds = (value: unknown) => (Array.isArray(value) ? value.map((v) => String(v)) : undefined);
      const modeIds = toIds(body.modeInjectionIds);
      const lorebookIds = toIds(body.lorebookIds);
      if (modeIds) conversation.modeInjectionIds = modeIds;
      if (lorebookIds) conversation.lorebookIds = lorebookIds;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "stop" && request.method === "POST") {
      // Abort the in-flight upstream fetch. Some providers take a moment to actually close the
      // socket after `controller.abort()` returns, so we proactively flush any throttled state
      // and broadcast immediately — the UI shouldn't have to wait for the next streaming chunk.
      // Intent interrupted: generateAnswer abort branch holds the queue.
      abortGeneration(conversation.id, "interrupted");
      generating.delete(conversation.id);
      // Interrupted terminal state (aligned with Codex): stop intent holds queued messages until
      // explicit resume. Also set here to cover idempotent stop when stream already ended.
      //
      //
      holdMessageQueue(conversation.id);
      broadcastConversation(conversation);
      // Aligned with send path: mark leftover pending tools as cancelled on user stop
      // so next regenerate/continue does not replay empty-output pending tools (Android 05c12488).
      //
      //
      finishInterruptedPendingToolsInConversation(conversation);
      const lastNode = conversation.messages[conversation.messages.length - 1];
      if (lastNode) {
        const msg = lastNode.messages[lastNode.selectIndex];
        if (msg) {
          // Strip the loading placeholder — otherwise the user sees the typing "..." linger
          // because the placeholder part rendering doesn't depend on isGenerating.
          stripLoadingPlaceholder(msg);
          // #59: stop is terminal — stamp finished tool cards here; in-flight cards stay unstamped for UI hiding.
          //
          finishToolParts(msg);
          if (!msg.finishedAt) msg.finishedAt = new Date().toISOString();
        }
        broadcastNodeUpdate(conversation, lastNode);
      }
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "stopped" });
    }
    // ── Message send queue (FIFO queueing while generating) ──────────────
    // Unified across engines: enqueued via StartOrSteer, dispatched by orchestrator on turn completion.
    //
    if (sub === "queue/pause" && request.method === "POST") {
      pauseMessageQueue(conversation.id);
      broadcastConversation(conversation);
      return json({ status: "paused" });
    }
    if (sub === "queue/resume" && request.method === "POST") {
      resumeMessageQueue(conversation.id);
      broadcastConversation(conversation);
      // Resume tries to dispatch head immediately if idle.
      if (!generating.has(conversation.id)) dispatchMessageQueue(conversation.id);
      return json({ status: "resumed" });
    }
    const queueItem = sub.match(/^queue\/([^/]+)$/);
    if (queueItem && request.method === "DELETE") {
      const removed = removeQueuedMessage(conversation.id, decodeURIComponent(queueItem[1]));
      if (!removed) return error("Queue item not found", 404);
      broadcastConversation(conversation);
      return json({ status: "deleted" });
    }
    if (queueItem && request.method === "POST") {
      const body = await readJson<{ parts?: JsonValue[] }>(request);
      const itemId = decodeURIComponent(queueItem[1]);
      const ok = editQueuedMessage(conversation.id, itemId, (body.parts ?? []) as MessagePart[]);
      if (!ok) return error("Queue item not found", 404);
      // Editing invalidates the same-id entry in steering (stale snapshot) — remove from steering
      // so the edited message dispatches at turn end with accurate content.
      removeSteeringMessage(conversation.id, itemId);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    if (sub === "voice/send" && request.method === "POST") {
      // Voice mode: send transcribed message and return assistant text for TTS playback.
      // Shares MessageQueue: idle sends directly; busy enqueues and delivers text via reply channel.
      //
      if (compressing.has(conversation.id)) {
        return error("Compaction is already in progress, please wait", 409, "compress_in_progress");
      }
      const body = await readJson<{ parts?: JsonValue[] }>(request);
      const text = textFromParts((body.parts ?? []) as MessagePart[]).trim();
      if (!text) return error("Empty utterance", 400);
      const assistant = findAssistant(conversation.assistantId);
      const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
      const processedParts = applyInputRegexTransformParts((body.parts ?? []) as MessagePart[], assistant);

      const idle = !generating.has(conversation.id);
      let reply: string | null;
      if (idle) {
        // Idle direct send: persist user message -> generate -> read assistant text after completion.
        // Releases any interrupt hold, same as send.
        releaseMessageQueueHold(conversation.id);
        const userMessage = message("USER", markOcrPendingParts(processedParts, picked.model));
        bumpAnalyticsMsgCount();
        const userNode = { id: id(), messages: [userMessage], selectIndex: 0 };
        conversation.messages.push(userNode);
        conversation.chatSuggestions = [];
        conversation.updateAt = Date.now();
        if (!conversation.title) conversation.title = "New Conversation";
        persistConversation(conversation);
        broadcastConversation(conversation);
        reply = await (async () => {
          checkoutConversation(conversation.id);
          try {
            userMessage.parts = await attachOcrToImageParts(userMessage.parts, picked.model);
            if (getConversation(conversation.id) !== conversation) return null;
            conversation.updateAt = Date.now();
            persistConversation(conversation);
            broadcastNodeUpdate(conversation, userNode);
            await generateAnswer(conversation);
            if (getConversation(conversation.id) !== conversation) return null;
            // Read newly generated assistant message (last); abort/failure/empty falls back to null.
            const lastNode = conversation.messages[conversation.messages.length - 1];
            const assistantMsg = lastNode?.messages?.[lastNode.selectIndex];
            const replyText = assistantMsg?.role === "ASSISTANT" ? textFromParts(assistantMsg.parts).trim() : "";
            return replyText.length > 0 ? replyText : null;
          } finally {
            releaseConversation(conversation.id);
          }
        })();
      } else {
        // Busy: enqueue with waitingReply and await reply channel after turn dispatch.
        // Deliberately omits steering: voice mode needs a dedicated reply for TTS rather than merging into an active turn.
        //
        //
        const item = enqueueMessage(conversation.id, processedParts, { waitingReply: true });
        broadcastConversation(conversation);
        reply = await waitForQueuedReply(conversation.id, item.id);
      }
      return json({ status: "ok", reply });
    }
    if (sub === "regenerate-title" && request.method === "POST") {
      try {
        // Manual 'Regenerate title' uses fast model if configured, else falls back to conversation model.
        //
        const title = await generateTitleForConversation(
          conversation,
          resolveFastModelId() ?? conversationModelIdFor(conversation),
        );
        // R7-4: discard result if client cancelled/disconnected before completion.
        if (request.signal.aborted) return error("Client cancelled", 499);
        // Batch 6 G1: discard if conversation was deleted/replaced during title generation.
        //
        if (getConversation(conversation.id) !== conversation) return error("Conversation not found", 404);
        conversation.title = title;
      } catch (err) {
        return error(err instanceof Error ? err.message : String(err), 400);
      }
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ status: "updated", title: conversation.title });
    }
    if (sub === "regenerate" && request.method === "POST") {
      // Compaction exclusion: see send endpoint.
      if (compressing.has(conversation.id)) {
        return error("Compaction is already in progress, please wait", 409, "compress_in_progress");
      }
      const body = await readJson<{ messageId?: string }>(request);
      // 2-1: abort any active stream first so old stream cannot become orphaned and write ghost frames.
      //
      //
      abortGeneration(conversation.id, "replaced");
      generating.delete(conversation.id);
      finishInterruptedPendingToolsInConversation(conversation);
      let regenerateAtNodeId: string | undefined;
      if (body.messageId) {
        const nodeIndex = conversation.messages.findIndex((n) =>
          n.messages.some((m) => m.id === body.messageId),
        );
        if (nodeIndex >= 0) {
          const targetNode = conversation.messages[nodeIndex];
          const targetMsg = targetNode.messages.find((m) => m.id === body.messageId);
          if (targetMsg?.role === "ASSISTANT") {
            // Aligned with Android regenerateAtMessage: regenerating ASSISTANT appends a new branch on the same node
            // (preserving old reply for <2/2> switcher) and truncates subsequent nodes.
            //
            //
            //
            conversation.messages = conversation.messages.slice(0, nodeIndex + 1);
            const assistant = findAssistant(conversation.assistantId);
            const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
            const newMsg = message("ASSISTANT", [], picked.model.id);
            targetNode.messages.push(newMsg);
            targetNode.selectIndex = targetNode.messages.length - 1;
            regenerateAtNodeId = targetNode.id;
          } else {
            // USER regenerate: truncate to this USER node (inclusive), discarding subsequent assistant.
            truncateConversationForRegenerate(conversation, body.messageId);
          }
        } else {
          truncateConversationForRegenerate(conversation, body.messageId);
        }
      } else {
        truncateConversationForRegenerate(conversation, body.messageId);
      }
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      void generateAnswer(conversation, regenerateAtNodeId);
      return json({ status: "accepted" }, { status: 202 });
    }
    const nodeSelect = sub.match(/^nodes\/([^/]+)\/select$/);
    if (nodeSelect && request.method === "POST") {
      const body = await readJson<{ selectIndex?: number }>(request);
      const node = conversation.messages.find((item) => item.id === decodeURIComponent(nodeSelect[1]));
      if (!node) return error("Node not found", 404);
      const nextIndex = Number(body.selectIndex ?? node.selectIndex);
      if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= node.messages.length) return error("Invalid branch index", 400);
      node.selectIndex = nextIndex;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      // I-2: edits to older nodes must push id-addressed node_update for windowed clients.
      //
      broadcastNodeUpdate(conversation, node);
      broadcastConversation(conversation);
      return json({ status: "updated" });
    }
    const messageDelete = sub.match(/^messages\/([^/]+)$/);
    if (messageDelete && request.method === "DELETE") {
      const messageId = decodeURIComponent(messageDelete[1]);
      let changed = false;
      let survivingChangedNode: MessageNode | null = null;
      conversation.messages = conversation.messages
        .map((node) => {
          const messages = node.messages.filter((msg) => msg.id !== messageId);
          if (messages.length !== node.messages.length) changed = true;
          const next = { ...node, messages, selectIndex: Math.min(node.selectIndex, Math.max(messages.length - 1, 0)) };
          if (messages.length !== node.messages.length && messages.length > 0) survivingChangedNode = next;
          return next;
        })
        .filter((node) => node.messages.length > 0);
      if (!changed) return error("Message not found", 404);
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      // I-2: deleting a branch within a surviving node also pushes id-addressed node_update.
      //
      if (survivingChangedNode) broadcastNodeUpdate(conversation, survivingChangedNode);
      broadcastConversation(conversation);
      return json({ status: "deleted" });
    }
    const messageEdit = sub.match(/^messages\/([^/]+)\/edit$/);
    if (messageEdit && request.method === "POST") {
      // Compaction exclusion: see send endpoint.
      if (compressing.has(conversation.id)) {
        return error("Compaction is already in progress, please wait", 409, "compress_in_progress");
      }
      const body = await readJson<{ parts?: JsonValue[] }>(request);
      // 2-1: abort any active stream first so old stream cannot become orphaned and write ghost frames.
      //
      //
      abortGeneration(conversation.id, "replaced");
      generating.delete(conversation.id);
      finishInterruptedPendingToolsInConversation(conversation);
      const messageId = decodeURIComponent(messageEdit[1]);
      const nodeIndex = conversation.messages.findIndex((node) => node.messages.some((msg) => msg.id === messageId));
      if (nodeIndex < 0) return error("Message not found", 404);
      const node = conversation.messages[nodeIndex];
      const msg = node.messages.find((item) => item.id === messageId)!;
      const assistant = findAssistant(conversation.assistantId);
      const picked = findModel(assistant.chatModelId ?? state.settings.chatModelId);
      // Boundary assertion: body.parts from frontend matches UIMessagePart[]
      const editedParts = msg.role === "USER"
        ? applyInputRegexTransformParts((body.parts ?? msg.parts) as MessagePart[], assistant)
        : (body.parts ?? msg.parts) as MessagePart[];
      // Aligned with Android ChatService.editMessage: append a new branch instead of overwriting.
      // USER edit truncates subsequent nodes and regenerates; ASSISTANT edit only adds a branch.
      //
      //
      const edited = message(msg.role, markOcrPendingParts(editedParts, picked.model), msg.modelId);
      node.messages.push(edited);
      node.selectIndex = node.messages.length - 1;
      if (msg.role === "USER") {
        conversation.messages = conversation.messages.slice(0, nodeIndex + 1);
        conversation.chatSuggestions = [];
      }
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      // I-2: push id-addressed node_update for edited node; subsequent truncation is caught by manifest.
      broadcastNodeUpdate(conversation, node);
      broadcastConversation(conversation);
      if (msg.role === "USER") {
        void (async () => {
          // R2-2: hold own ref across OCR continuation (same as messages POST).
          checkoutConversation(conversation.id);
          try {
            edited.parts = await attachOcrToImageParts(edited.parts, picked.model);
            // Batch 6 G1: discard if conversation was deleted/replaced during OCR.
            if (getConversation(conversation.id) !== conversation) return;
            conversation.updateAt = Date.now();
            persistConversation(conversation);
            broadcastNodeUpdate(conversation, node);
            void generateAnswer(conversation);
          } finally {
            releaseConversation(conversation.id);
          }
        })();
      }
      return json({ status: "updated" }, { status: msg.role === "USER" ? 202 : 200 });
    }
    const messageTranslate = sub.match(/^messages\/([^/]+)\/translate$/);
    if (messageTranslate && request.method === "POST") {
      const body = await readJson<{ targetLanguage?: string }>(request).catch(() => ({ targetLanguage: "" }));
      const messageId = decodeURIComponent(messageTranslate[1]);
      const node = conversation.messages.find((n) => n.messages.some((item) => item.id === messageId));
      const msg = node?.messages.find((item) => item.id === messageId);
      if (!node || !msg) return error("Message not found", 404);
      const sourceText = textFromParts(msg.parts).trim();
      if (!sourceText) return error("Message has no text to translate", 400);
      const targetLanguage = String(body.targetLanguage ?? "").trim() || Intl.DateTimeFormat().resolvedOptions().locale;
      msg.translation = "正在翻译...";
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      void (async () => {
        // R2-2: hold own ref across streaming translation (may exceed 60s sweep idle window).
        checkoutConversation(conversation.id);
        try {
          // Unconfigured/deleted translation model -> fall back to conversation model (never pass sentinel to findModel).
          //
          const translationModelId = modelExists(state.settings.translateModeId)
            ? state.settings.translateModeId
            : conversationModelIdFor(conversation);
          const pickedTranslationModel = findModel(translationModelId);
          const useQwenMt = isQwenMtModel(pickedTranslationModel.model.modelId);
          const prompt = useQwenMt
            ? sourceText
            : applyPlaceholders(state.settings.translatePrompt || DEFAULT_TRANSLATION_PROMPT, {
                source_text: sourceText,
                target_lang: targetLanguage,
              });
          let streamedTranslation = "";
          let lastNodeBroadcastAt = 0;
          msg.translation = await fetchAuxiliaryText(translationModelId, prompt, "translation", {
            reasoningLevel: useQwenMt ? null : (state.settings.translateThinkingBudget ?? 0) > 0 ? "LOW" : null,
            temperature: useQwenMt ? 0.3 : null,
            topP: useQwenMt ? 0.95 : null,
            conversationId: conversation.id,
            customBody: useQwenMt
              ? { translation_options: { source_lang: "auto", target_lang: englishLanguageName(targetLanguage) } }
              : undefined,
            stream: !useQwenMt,
            // 2-3: onDelta updates memory + 33ms throttled node broadcast (instead of full DB rewrite per token).
            //
            //
            onDelta: (delta) => {
              streamedTranslation += delta;
              msg.translation = streamedTranslation || "正在翻译...";
              const now = Date.now();
              if (now - lastNodeBroadcastAt >= 33) {
                lastNodeBroadcastAt = now;
                broadcastNodeUpdate(conversation, node);
              }
            },
          });
        } catch (err) {
          msg.translation = `Translation failed: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          // 2-3: persist once in finally (also fixes non-streaming Qwen-MT and failure paths not persisting).
          //
          // Batch 6 G1: skip persist if conversation was deleted/replaced during translation.
          if (getConversation(conversation.id) === conversation) {
            conversation.updateAt = Date.now();
            persistConversation(conversation);
            // I-2: push final id-addressed node_update so throttled tail and windowed clients get final text.
            //
            broadcastNodeUpdate(conversation, node);
            broadcastConversation(conversation);
          }
          releaseConversation(conversation.id);
        }
      })();
      return json({ status: "accepted", translation: msg.translation }, { status: 202 });
    }
    if (sub === "compress" && request.method === "POST") {
      const body = await readJson<{ additionalPrompt?: string; targetTokens?: number; keepRecentMessages?: number }>(request);
      // Concurrency guard: server must reject overlapping compactions on the same conversation.
      //
      if (compressing.has(conversation.id)) {
        return error("Compaction is already in progress, please wait", 409, "compress_in_progress");
      }
      // 2-1: abort any active stream first so old stream cannot become orphaned and write ghost frames.
      //
      //
      // Intent replaced: compaction is a next user action, not a stop, so queue is not held.
      abortGeneration(conversation.id, "replaced");
      generating.delete(conversation.id);
      finishInterruptedPendingToolsInConversation(conversation);
      // Server-authoritative compaction status: broadcast engine-status and track in compressing registry
      // so SSE reconnects restore the progress bar.
      //
      const compressStartedAt = Date.now();
      compressing.set(conversation.id, compressStartedAt);
      broadcastEngineStatus(conversation.id, { busy: true, phase: "compacting", startedAt: compressStartedAt });
      broadcastList(); // Light up sidebar green dot immediately (list isGenerating includes compacting)
      try {
        // P5: manual compaction prefers engine-native compaction (compacts engine context, leaving UI history intact).
        // Dispatches via engine registry; returns null on chat or unavailable workspace -> falls back to UI compaction.
        //
        //
        //
        //
        const engineResult = await compactEngineConversation(conversation, String(body.additionalPrompt ?? ""), request.signal);
        if (engineResult) {
          return json({ status: "compressed", engine: engineResult.engine, summaries: [engineResult.summary] });
        }
        // R7-4: pass request.signal so client cancel aborts before persisting.
        //
        const summaries = await compressConversation(
          conversation,
          String(body.additionalPrompt ?? ""),
          Math.max(256, Number(body.targetTokens ?? 2000) || 2000),
          Math.max(0, Number(body.keepRecentMessages ?? 32) || 0),
          request.signal,
        );
        return json({ status: "compressed", summaries });
      } catch (err) {
        // User abort is normal, not an error: swallow silently without error center or error toast.
        //
        if (err instanceof DOMException && err.name === "AbortError") {
          return json({ status: "aborted" });
        }
        // Forward CodedError code for frontend i18n lookup (message as fallback; see foundation/errors).
        const errorCode = err instanceof CodedError ? err.errorCode : undefined;
        return error(err instanceof Error ? err.message : String(err), 400, errorCode);
      } finally {
        compressing.delete(conversation.id);
        // Duplicate busy:false with workspace orchestrator finally is idempotent and harmless.
        broadcastEngineStatus(conversation.id, { busy: false });
        broadcastList(); // Turn off green dot
        // Compaction finished -> resume dispatching queued messages (was gated by compressing).
        //
        dispatchMessageQueue(conversation.id);
      }
    }
    if (sub === "fork" && request.method === "POST") {
      const body = await readJson<{ messageId?: string }>(request);
      const messageId = String(body.messageId ?? "");
      const nodeIndex = conversation.messages.findIndex((node) => node.messages.some((msg) => msg.id === messageId));
      if (nodeIndex < 0) return error("Message not found", 404);
      // Nodes must get new ids (pc_message_node.id is global PK; reusing source ids steals rows via ON CONFLICT).
      // Matches Android forkConversationAtMessage Uuid.random(); message ids are preserved.
      //
      const forkedNodes = (JSON.parse(JSON.stringify(conversation.messages.slice(0, nodeIndex + 1))) as MessageNode[])
        .map((node) => ({ ...node, id: id() }));
      const forkId = id();
      const fork: Conversation = {
        ...JSON.parse(JSON.stringify(conversation)),
        id: forkId,
        // Title '(N)' numbering without stacking (matches APP 458c16df/95fed05e): pick first free index
        // under the same assistant using live DB metadata.
        //
        title: forkConversationTitle(
          conversation.title,
          new Set((getConversationsDb() ? listConversationMetas(getConversationsDb()!, conversation.assistantId) : []).map((meta) => meta.title)),
        ),
        messages: forkedNodes,
        isPinned: false,
        createAt: Date.now(),
        updateAt: Date.now(),
        // P7: compaction records are deep-copied above; encoder skips records whose cut point is outside fork prefix.
        //
      };
      registerConversation(fork); // Fork tree copied from in-memory source; memory is authoritative
      persistConversation(fork);
      broadcastList();
      return json({ conversationId: fork.id });
    }
    if (sub === "agent-mode" && request.method === "POST") {
      const body = await readJson<{ mode?: "build" | "plan" }>(request);
      const targetMode = body.mode === "plan" ? "plan" : "build";
      conversation.agentMode = targetMode;
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      return json({ ok: true, agentMode: targetMode });
    }
    if (sub === "tool-approval" && request.method === "POST") {
      const body = await readJson<{ toolCallId?: string; approved?: boolean; reason?: string; answer?: string }>(request);
      let changed = false;
      for (const node of conversation.messages) {
        for (const msg of node.messages) {
          msg.parts = msg.parts.map((part) => {
            if (!part || typeof part !== "object" || Array.isArray(part) || part.type !== "tool" || part.toolCallId !== body.toolCallId) return part;
            changed = true;
            return {
              ...part,
              approvalState: body.approved
                ? { type: body.answer ? "answered" : "approved", answer: body.answer ?? "" }
                : { type: "denied", reason: body.reason ?? "" },
            };
          });
        }
      }
      let isPlanApproval = false;
      for (const node of conversation.messages) {
        for (const msg of node.messages) {
          for (const part of msg.parts) {
            if (part && typeof part === "object" && (part as any).type === "tool" && (part as any).toolCallId === body.toolCallId && (part as any).toolName === "propose_plan") {
              if (body.approved) isPlanApproval = true;
            }
          }
        }
      }
      if (isPlanApproval) {
        conversation.agentMode = "build";
      }
      if (!changed) return error("Tool call not found", 404);
      conversation.updateAt = Date.now();
      persistConversation(conversation);
      broadcastConversation(conversation);
      // P3 (spec §4.4): deliver approval to in-flight waiter first (approval-gate) so generation stays alive.
      // Without a waiter, consult engine registry's resumeSemantics: run-and-suspend engines (pi) only record
      // state (re-triggering would duplicate the last user message; dangling toolCalls self-heal next turn).
      //
      //
      //
      //
      //
      const consumed = resolveToolApproval(conversation.id, String(body.toolCallId ?? ""), {
        approved: body.approved === true,
        ...(body.reason ? { reason: String(body.reason) } : {}),
        // ask_user: forward answer payload to in-flight waiter so pi engine feeds it back to the model.
        ...(body.answer != null ? { answer: String(body.answer) } : {}),
      });
      if (consumed || resolveEngineForConversation(conversation).resumeSemantics === "run-and-suspend") {
        return json({ status: "accepted" }, { status: 202 });
      }
      const hasPendingTools = conversation.messages.some((node) =>
        node.messages.some((msg) => hasPendingToolApproval(msg))
      );
      if (!hasPendingTools) {
        void generateAnswer(conversation);
        return json({ status: "accepted" }, { status: 202 });
      }
      return json({ status: "updated" });
    }
    } finally {
      releaseConversation(conversation.id);
    }
  }
  return null;
}
