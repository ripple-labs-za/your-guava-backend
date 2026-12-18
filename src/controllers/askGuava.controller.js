const logger = require('../utils/logger');
// Ask Guava: cached and refreshed insights, the chat answer and its SSE stream, paid-credit metering and chat persistence.
// Moved from forecasts.controller.js by BE-11-T04; behaviour unchanged.
const crypto = require('crypto');
const mongoose = require('mongoose');
const InsightChat = require('../models/InsightChat.model');
const { prepareChatConversation, buildBusinessChatRequest, buildBusinessContext, buildContextStats, getCachedInsights, refreshInsights, generateBusinessChatResponse, streamBusinessChatResponse } = require('../services/anthropic.service');
const { meterGuavaCredits } = require('../services/usage.service');
const { activeCafeId } = require('../utils/tenancy');
const { abortWhenResponseCloses } = require('../utils/requestAbort');
const { isAbortError } = require('../services/anthropicClient.service');

const CHAT_IN_FLIGHT_WAIT_MS = 60_000;
// No provider key on this server (Q-20): refuse before any charge, in words for the owner, never as an answer.
const AI_UNAVAILABLE = Object.freeze({
  code: 'AI_UNAVAILABLE',
  charged: false,
  message: "Ask Guava isn't available right now. Nothing was charged.",
});

const getInsights = async (req, res, next) => {
  try {
    const result = await getCachedInsights(activeCafeId(req));
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// The exact scope/window used by the next answer, without metering or a provider call.
const getInsightContext = async (req, res, next) => {
  try {
    const context = await buildBusinessContext({
      cafeId: activeCafeId(req),
      orgId: req.user.orgId,
      authorizedCafeIds: req.user.role === 'manager' ? req.user.cafeIds : undefined,
    });
    return res.status(200).json({ success: true, contextStats: buildContextStats(context) });
  } catch (error) {
    return next(error);
  }
};

const paidRequestIdempotencyKey = (req, res) => {
  const key = String(req.get('Idempotency-Key') || '').trim();
  if (!key) {
    res.status(400).json({
      success: false,
      message: 'Idempotency-Key is required for paid AI requests',
    });
    return null;
  }
  if (key.length > 160) {
    res.status(400).json({ success: false, message: 'Idempotency-Key is too long' });
    return null;
  }
  return key;
};

const conversationSemanticHash = (conversation) =>
  crypto
    .createHash('sha256')
    .update(JSON.stringify(
      conversation.map((message) => ({
        role: String(message?.role || ''),
        content: String(message?.content || ''),
      }))
    ))
    .digest('hex');

const persistChatExchange = async ({
  chatId,
  cafeId,
  orgId,
  userId,
  idempotencyKey,
  conversation,
  result,
}) => {
  const userContent = Array.isArray(conversation)
    ? [...conversation]
      .reverse()
      .find((message) => message?.role === 'user' && typeof message.content === 'string')
      ?.content.trim().slice(0, 20000)
    : '';
  if (
    !mongoose.Types.ObjectId.isValid(chatId) ||
    !userContent ||
    typeof result?.answer !== 'string' ||
    !result.answer.trim()
  ) {
    return false;
  }

  const scope = {
    _id: chatId,
    cafeId,
    orgId,
    userId,
  };
  const assistantContent = result.answer.trim().slice(0, 20000);

  // The client can save the user turn before or after the AI request. Read the
  // current tail and use an updatedAt compare-and-swap so either ordering
  // produces one complete user/assistant exchange without duplicate retries.
  for (let attempt = 0; attempt < 4; attempt++) {
    const existing = await InsightChat.findOne(scope)
      .select('updatedAt messages.role messages.content +messages.requestKey')
      .lean();
    if (!existing) return false;
    if (existing.messages?.some((message) => message.requestKey === idempotencyKey)) {
      return true;
    }

    const tail = existing.messages?.[existing.messages.length - 1];
    const now = new Date();
    const messages = [];
    if (tail?.role !== 'user' || tail.content !== userContent) {
      messages.push({
        role: 'user',
        content: userContent,
        requestKey: idempotencyKey,
        createdAt: now,
        updatedAt: now,
      });
    }
    messages.push({
      role: 'assistant',
      content: assistantContent,
      requestKey: idempotencyKey,
      createdAt: now,
      updatedAt: now,
    });

    const updated = await InsightChat.findOneAndUpdate(
      {
        ...scope,
        updatedAt: existing.updatedAt,
        messages: { $not: { $elemMatch: { requestKey: idempotencyKey } } },
      },
      {
        $push: {
          messages: {
            $each: messages,
            $slice: -80,
          },
        },
        ...(result.contextStats && typeof result.contextStats === 'object'
          ? { $set: { contextStats: result.contextStats } }
          : {}),
      },
      { returnDocument: 'after', runValidators: true }
    );
    if (updated) return true;
  }

  // A highly contended chat can be retried by the client with the same
  // idempotency key; the committed usage result ensures no second AI charge.
  return false;
};

const persistChatExchangeWithoutBlockingDelivery = async (options) => {
  try {
    await persistChatExchange(options);
  } catch (error) {
    // The committed usage record contains the complete result for replay, so a
    // transient chat-history write must not turn a delivered answer into a 500.
    logger.error('chat_persistence_failed', { errorCode: String(error.code || error.name) });
  }
};

const refreshGeneratedInsights = async (req, res, next) => {
  const requestAbort = abortWhenResponseCloses(res);
  try {
    const idempotencyKey = paidRequestIdempotencyKey(req, res);
    if (!idempotencyKey) return;
    const { result, guavaCredits, replayed, coalesced } = await refreshInsights({
      cafeId: activeCafeId(req),
      orgId: req.user.orgId,
      userId: req.user.id,
      idempotencyKey,
      signal: requestAbort.signal,
      requestId: req.id,
    });
    return res.status(200).json({
      success: true,
      ...result,
      requiresRefresh: Boolean(result.requiresRefresh),
      cacheStatus: result.cacheStatus || 'fresh',
      guavaCredits,
      aiCredits: guavaCredits,
      meta: { replayed, coalesced },
    });
  } catch (error) {
    if (requestAbort.signal.aborted || res.destroyed) return;
    next(error);
  } finally {
    requestAbort.dispose();
  }
};

const chatInsights = async (req, res, next) => {
  const requestAbort = abortWhenResponseCloses(res);
  try {
    const cafeId = activeCafeId(req);
    const orgId = req.user.orgId;
    const authorizedCafeIds = req.user.role === 'manager' ? req.user.cafeIds : undefined;
    const { chatId } = req.body || {};
    const conversation = await prepareChatConversation({ body: req.body, cafeId, orgId, authorizedCafeIds });

    if (!process.env.ANTHROPIC_API_KEY) {
      return res.status(503).json({
        success: false, ...AI_UNAVAILABLE, details: { retryable: false, charged: false },
      });
    }

    const idempotencyKey = paidRequestIdempotencyKey(req, res);
    if (!idempotencyKey) return;

    const prepared = await buildBusinessChatRequest({ cafeId, orgId, authorizedCafeIds, messages: conversation });
    const { result, guavaCredits, replayed } = await meterGuavaCredits({
      localChatResult: prepared.localResult,
      orgId,
      cafeId,
      userId: req.user.id,
      featureKey: 'ask_guava_chat',
      awaitInFlightMs: CHAT_IN_FLIGHT_WAIT_MS,
      relatedEntity: mongoose.Types.ObjectId.isValid(chatId)
        ? { kind: 'insight_chat', id: String(chatId) }
        : undefined,
      metadata: {
        messageCount: conversation.length,
        semanticHash: conversationSemanticHash(conversation),
      },
      idempotencyKey,
      signal: requestAbort.signal,
      run: () => generateBusinessChatResponse({
        cafeId,
        orgId,
        authorizedCafeIds,
        messages: conversation,
        prepared,
        signal: requestAbort.signal,
        requestId: req.id,
      }),
    });
    await persistChatExchangeWithoutBlockingDelivery({
      chatId,
      cafeId,
      orgId,
      userId: req.user.id,
      idempotencyKey,
      conversation,
      result,
    });
    return res.status(200).json({
      success: true,
      ...result,
      aiCredits: guavaCredits,
      guavaCredits,
      meta: { replayed: Boolean(replayed) },
    });
  } catch (error) {
    if (requestAbort.signal.aborted || res.destroyed) return;
    next(error);
  } finally {
    requestAbort.dispose();
  }
};

const writeStreamEvent = (res, event, data) => {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
};

const openSse = (res) => {
  if (res.headersSent) return;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();
};

const streamChatInsights = async (req, res, next) => {
  const requestAbort = abortWhenResponseCloses(res);
  let heartbeat;
  const stopHeartbeat = () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
  };
  const startStream = () => {
    openSse(res);
    if (heartbeat || requestAbort.signal.aborted) return;
    // Comments keep the connection alive while the provider thinks. They are
    // not answer text and must never mark the credit reservation delivered.
    heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': ping\n\n');
    }, 15_000);
    heartbeat.unref?.();
  };
  requestAbort.signal.addEventListener('abort', stopHeartbeat, { once: true });
  try {
    const cafeId = activeCafeId(req);
    const orgId = req.user.orgId;
    const authorizedCafeIds = req.user.role === 'manager' ? req.user.cafeIds : undefined;
    const { chatId } = req.body || {};
    const conversation = await prepareChatConversation({ body: req.body, cafeId, orgId, authorizedCafeIds });

    if (!process.env.ANTHROPIC_API_KEY) {
      // One error event and no answer, so nothing reaches the chat history as Guava's reply.
      openSse(res);
      writeStreamEvent(res, 'error', { code: AI_UNAVAILABLE.code, charged: false, credits: 0, retryable: false, message: AI_UNAVAILABLE.message });
      res.end();
      return;
    }

    const idempotencyKey = paidRequestIdempotencyKey(req, res);
    if (!idempotencyKey) return;

    const prepared = await buildBusinessChatRequest({ cafeId, orgId, authorizedCafeIds, messages: conversation });
    const { result, guavaCredits, replayed } = await meterGuavaCredits({
      localChatResult: prepared.localResult,
      orgId,
      cafeId,
      userId: req.user.id,
      featureKey: 'ask_guava_chat',
      awaitInFlightMs: CHAT_IN_FLIGHT_WAIT_MS,
      relatedEntity: mongoose.Types.ObjectId.isValid(chatId)
        ? { kind: 'insight_chat', id: String(chatId) }
        : undefined,
      metadata: {
        messageCount: conversation.length,
        semanticHash: conversationSemanticHash(conversation),
        stream: true,
      },
      idempotencyKey,
      signal: requestAbort.signal,
      run: (meter) => {
        startStream();

        return streamBusinessChatResponse({
          cafeId,
          orgId,
          authorizedCafeIds,
          messages: conversation,
          prepared,
          onDelta: (text) => {
            if (!text || res.destroyed || res.writableEnded) return;
            writeStreamEvent(res, 'delta', { text });
            if (text.trim()) meter.markDelivered();
          },
          signal: requestAbort.signal,
          requestId: req.id,
          meter,
        });
      },
    });

    if (res.destroyed) {
      await persistChatExchangeWithoutBlockingDelivery({
        chatId, cafeId, orgId, userId: req.user.id, idempotencyKey, conversation, result,
      });
      return;
    }
    openSse(res);
    if ((replayed || result?.charged === false) && result?.answer) {
      writeStreamEvent(res, 'delta', { text: result.answer });
    }
    await persistChatExchangeWithoutBlockingDelivery({
      chatId,
      cafeId,
      orgId,
      userId: req.user.id,
      idempotencyKey,
      conversation,
      result,
    });
    writeStreamEvent(res, 'done', {
      ...(result.charged === false ? { charged: false, credits: 0 } : {}),
      generatedAt: result.generatedAt,
      contextStats: result.contextStats,
      aiCredits: guavaCredits,
      guavaCredits,
      replayed: Boolean(replayed),
    });
    res.end();
  } catch (error) {
    const charged = error.guavaCharge?.status === 'committed' ? true
      : error.guavaCharge?.status === 'refunded' ? false : null;
    if (charged && error.guavaResult) {
      await persistChatExchangeWithoutBlockingDelivery({
        chatId: req.body.chatId,
        cafeId: activeCafeId(req),
        orgId: req.user.orgId,
        userId: req.user.id,
        idempotencyKey: String(req.get('Idempotency-Key') || '').trim(),
        conversation: req.body.messages || [{ role: 'user', content: req.body.question }],
        result: error.guavaResult,
      });
    }
    if (requestAbort.signal.aborted || res.destroyed) return;
    if (!error.wrappedProviderError && !isAbortError(error)) {
      logger.error('ask_guava_stream_failed', { requestId: req.id, code: error.code || error.name });
    }
    if (res.headersSent) {
      writeStreamEvent(res, 'error', {
        code: charged ? 'AI_STREAM_INTERRUPTED' : (error.code || 'AI_CHAT_FAILED'),
        charged,
        credits: charged ? error.guavaCharge.credits : 0,
        retryable: error.details?.retryable !== false,
        message: charged
          ? 'The AI service stopped this answer part-way. It had started, so it was charged.'
          : charged === false ? (error.exposeMessage ? error.message : 'The AI analyst could not complete this request. Nothing was charged. Please retry.')
            : 'The charge could not be confirmed. Retry this request with the same key.',
      });
      return res.end();
    }
    return next(error);
  } finally {
    stopHeartbeat();
    requestAbort.signal.removeEventListener('abort', stopHeartbeat);
    requestAbort.dispose();
  }
};

module.exports = {
  getInsightContext, getInsights, refreshGeneratedInsights, chatInsights, streamChatInsights,
};
