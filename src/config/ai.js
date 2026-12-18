// Guava uses Opus 5.5 for every feature. Legacy environment variables can
// confirm this choice but cannot route requests to any other model.
const DEFAULT_MODEL = 'claude-opus-5-5';

// Anthropic USD per million tokens, including 5-minute ephemeral cache writes.
const MODELS = Object.freeze({
  [DEFAULT_MODEL]: Object.freeze({
    label: 'Claude Opus 5.5', minCacheableTokens: 512,
    price: Object.freeze({ input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 }),
  }),
});

// Opus always thinks. These output budgets include thinking and the visible reply.
const FEATURES = Object.freeze({
  chat: Object.freeze({ env: 'AI_MODEL_CHAT', maxTokens: 5600 }),
  insights: Object.freeze({ env: 'AI_MODEL_INSIGHTS', maxTokens: 4096 }),
  columnMapping: Object.freeze({ env: 'AI_MODEL_COLUMN_MAPPING', maxTokens: 2048 }),
  menuReview: Object.freeze({ env: 'AI_MODEL_MENU_REVIEW', maxTokens: 2000 }),
});

const featureSpec = (feature) => {
  const spec = Object.hasOwn(FEATURES, feature) ? FEATURES[feature] : null;
  if (!spec) throw new Error(`Unknown AI feature: ${feature}`);
  return spec;
};

const invalidSetting = (feature) => {
  const spec = featureSpec(feature);
  for (const variable of [spec.env, 'ANTHROPIC_MODEL']) {
    const value = String(process.env[variable] || '').trim();
    if (value && value !== DEFAULT_MODEL) return { variable, model: value };
  }
  return null;
};

const modelFor = (feature) => {
  featureSpec(feature);
  return DEFAULT_MODEL;
};

const requestSettings = (feature) => {
  const invalid = invalidSetting(feature);
  if (invalid) {
    throw Object.assign(
      new Error(invalid.variable + ' names ' + invalid.model + '. Only ' + DEFAULT_MODEL + ' is permitted.'),
      { code: 'AI_MODEL_UNKNOWN' }
    );
  }
  return {
    model: DEFAULT_MODEL,
    max_tokens: FEATURES[feature].maxTokens,
    output_config: { effort: 'low' },
  };
};

/** Refuse incompatible configuration at startup in hardened environments. */
const aiModelProblems = () => Object.keys(FEATURES).flatMap((feature) => {
  const invalid = invalidSetting(feature);
  if (!invalid) return [];
  return [FEATURES[feature].env + ' (or ANTHROPIC_MODEL) names unknown model ' + invalid.model];
});

const PER_MILLION = 1_000_000;

/** USD cost of one provider call from its diagnostics; null for a model with no price (the stub, a test double). */
const usageCostUsd = ({ model, inputTokens = 0, outputTokens = 0, cacheCreationInputTokens = 0, cacheReadInputTokens = 0 } = {}) => {
  const price = model === DEFAULT_MODEL ? MODELS[DEFAULT_MODEL].price : null;
  if (!price) return null;
  const cost = (inputTokens * price.input + outputTokens * price.output
    + cacheCreationInputTokens * price.cacheWrite + cacheReadInputTokens * price.cacheRead) / PER_MILLION;
  return Number(cost.toFixed(6));
};

module.exports = { DEFAULT_MODEL, FEATURES, MODELS, aiModelProblems, modelFor, requestSettings, usageCostUsd };
