const fs = require('fs');
const path = require('path');

const KEYS = ['ANTHROPIC_MODEL', 'AI_MODEL_CHAT', 'AI_MODEL_INSIGHTS', 'AI_MODEL_COLUMN_MAPPING', 'AI_MODEL_MENU_REVIEW'];
const OPUS = 'claude-opus-5-5';

describe('AI model configuration', () => {
  let saved;
  let config;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    KEYS.forEach((key) => delete process.env[key]);
    config = require('../../src/config/ai');
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it.each([
    ['chat', 5600], ['insights', 4096], ['columnMapping', 2048], ['menuReview', 2000],
  ])('pins %s to Opus including its thinking budget', (feature, maxTokens) => {
    expect(config.DEFAULT_MODEL).toBe(OPUS);
    expect(Object.keys(config.MODELS)).toEqual([OPUS]);
    const request = { model: OPUS, max_tokens: maxTokens, output_config: { effort: 'low' } };
    expect(config.requestSettings(feature)).toEqual(request);
    process.env.ANTHROPIC_MODEL = '  ' + OPUS + ' ';
    process.env[config.FEATURES[feature].env] = '  ';
    expect(config.requestSettings(feature)).toEqual(request);
    expect(config.aiModelProblems()).toEqual([]);
    process.env[config.FEATURES[feature].env] = 'claude-haiku-4-5';
    expect(config.modelFor(feature)).toBe(OPUS);
    expect(() => config.requestSettings(feature)).toThrow(/Only claude-opus-5-5 is permitted/);
    expect(config.aiModelProblems()).toHaveLength(1);
  });

  it.each(['claude-haiku-4-5-20251001', 'claude-haiku-5-5', 'claude-sonnet-5', 'legacy-model-typo'])(
    'blocks a stale global setting of %s even under a valid feature setting', (other) => {
      process.env.ANTHROPIC_MODEL = other;
      process.env.AI_MODEL_CHAT = OPUS;
      for (const feature of Object.keys(config.FEATURES)) {
        expect(() => config.requestSettings(feature)).toThrow(/^ANTHROPIC_MODEL names /);
      }
      expect(config.aiModelProblems()).toHaveLength(4);
    }
  );

  it('names an unknown model instead of sending it to the provider', () => {
    process.env.AI_MODEL_MENU_REVIEW = 'claude-sonnet-4';
    expect(() => config.requestSettings('menuReview')).toThrow(/AI_MODEL_MENU_REVIEW names claude-sonnet-4/);
    expect(config.aiModelProblems()).toEqual(['AI_MODEL_MENU_REVIEW (or ANTHROPIC_MODEL) names unknown model claude-sonnet-4']);
  });

  it('prices a provider call from its usage', () => {
    expect(config.usageCostUsd({
      model: OPUS, inputTokens: 10_000, outputTokens: 1_000, cacheReadInputTokens: 20_000, cacheCreationInputTokens: 0,
    })).toBe(0.064);
    expect(config.usageCostUsd({ model: 'test-model', inputTokens: 1 })).toBeNull();
  });

  it('keeps model ids out of every other source file', () => {
    const SRC = path.join(__dirname, '../../src');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.js') ? [full] : [];
    });
    const holders = walk(SRC)
      .filter((file) => /['"`]claude-[a-z0-9-]+['"`]/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file).split(path.sep).join('/'));
    expect(holders).toEqual(['config/ai.js']);
  });

  it('rejects inherited feature and model property names', () => {
    expect(() => config.requestSettings('constructor')).toThrow(/Unknown AI feature/);
    process.env.AI_MODEL_CHAT = 'constructor';
    expect(() => config.requestSettings('chat')).toThrow(/Only claude-opus-5-5 is permitted/);
    expect(config.aiModelProblems()).toContain('AI_MODEL_CHAT (or ANTHROPIC_MODEL) names unknown model constructor');
    expect(config.usageCostUsd({ model: 'constructor', inputTokens: 1 })).toBeNull();
  });

  it('prices diagnostics with the operation feature fallback, including cache tokens', () => {
    process.env.AI_MODEL_INSIGHTS = OPUS;
    const { providerDiagnostics } = require('../../src/services/ai/json');
    const diagnostics = providerDiagnostics({ usage: {
      input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300,
    } }, Date.now(), 'insight_refresh');
    expect(diagnostics).toMatchObject({ model: OPUS, estimatedCostUsd: 0.00706 });
  });
});
