/**
 * Re-export barrel (BE-11-T02). The AI features live in ./ai/*. Code outside
 * services/ai imports this path only: integration tests replace this module with
 * jest.mock(...), and a direct require of ./ai/* would bypass the mock.
 */
const insights = require('./ai/insights');
const { buildSummaryStats, fencedJson, contextBlockJson, COMPACT_MIN_CHARS, CACHEABLE_MIN_CHARS } = require('./ai/prompts');
const { buildBusinessContext, invalidateBusinessContext, _resetBusinessContextCache } = require('./ai/context');
const { prepareChatConversation, buildBusinessChatRequest, assertCafeInScope, buildContextStats, generateBusinessChatResponse } = require('./ai/chat');
const { streamBusinessChatResponse } = require('./ai/stream');
const { proposeColumnMapping, _resetMappingCache } = require('./ai/columnMapping');
const { extractJson, providerDiagnostics } = require('./ai/json');

module.exports = {
  extractJson,
  providerDiagnostics,
  _resetInsightsCache: insights._resetInsightsCache,
  buildSummaryStats,
  fencedJson, contextBlockJson, COMPACT_MIN_CHARS, CACHEABLE_MIN_CHARS,
  _resetMappingCache,
  buildBusinessContext,
  invalidateBusinessContext,
  _resetBusinessContextCache,
  invalidateInsights: insights.invalidateInsights,
  getCachedInsights: insights.getCachedInsights,
  generateInsights: insights.generateInsights,
  prepareChatConversation, buildBusinessChatRequest, assertCafeInScope, buildContextStats, generateBusinessChatResponse,
  proposeColumnMapping,
  refreshInsights: insights.refreshInsights,
  streamBusinessChatResponse,
};
