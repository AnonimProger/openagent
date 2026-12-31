import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_FALLBACK_MODEL,
  FEATURE_BRANCH_PREFIX,
  SELF_IMPROVE_SCOPE_RULES,
  buildIterationFixPrompt,
  buildModelCandidates,
  buildReviewPrompt,
  buildSyncedCatalog,
  formatIterationHistory,
  isModelUnavailableOutput,
  isRateLimitOutput,
  makeFeatureBranchName,
  parseReviewVerdict,
  rankModels,
  safeBranchSlug,
  scoreModelIntelligence,
  selectDefaultModel
} from './self-improve-lib.mjs';

test('safeBranchSlug produces a valid git branch component', () => {
  assert.equal(safeBranchSlug('Daily Self Improve!'), 'daily-self-improve');
  assert.equal(safeBranchSlug('  ...  '), 'task');
  assert.equal(safeBranchSlug('../../escape'), 'escape');
  assert.ok(!safeBranchSlug('../../escape').includes('/'));
  assert.equal(safeBranchSlug('a..b'), 'a.b');
  assert.equal(safeBranchSlug('feature.lock'), 'feature');
  assert.equal(safeBranchSlug('', 'fallback'), 'fallback');
  assert.match(safeBranchSlug('x'.repeat(100)), /^[a-z0-9._-]{1,48}$/);
  assert.ok(!safeBranchSlug('..').includes('..'));
});

test('makeFeatureBranchName is deterministic, isolated and git-safe', () => {
  const task = { requestId: 'Daily Self-Improve 2026-12-29', selfImprove: true };
  const first = makeFeatureBranchName(task, 123456789, 1);
  const second = makeFeatureBranchName(task, 123456789, 2);
  assert.equal(first, 'openagent/self-improve-daily-self-improve-2026-12-29-123456789-a1');
  assert.ok(first.startsWith(FEATURE_BRANCH_PREFIX));
  assert.notEqual(first, second);
  assert.ok(second.endsWith('-a2'));
  assert.ok(!first.includes('..'));
  assert.ok(first.length <= 100);

  const unsafe = makeFeatureBranchName({ requestId: 'a..b.lock' }, 42, 1);
  assert.ok(!unsafe.includes('..'));
  assert.ok(unsafe.length <= 100);
});

test('failure classifiers distinguish rate limits, missing models and generic errors', () => {
  assert.equal(isRateLimitOutput('Free usage limit reached'), true);
  assert.equal(isRateLimitOutput('HTTP 429 Too Many Requests'), true);
  assert.equal(isRateLimitOutput('quota exceeded'), true);
  assert.equal(isRateLimitOutput('normal failure'), false);

  assert.equal(isModelUnavailableOutput('Error: model provider/foo not found'), true);
  assert.equal(isModelUnavailableOutput('unknown model: foo'), true);
  assert.equal(isModelUnavailableOutput('provider is not configured'), true);
  assert.equal(isModelUnavailableOutput('test suite failed'), false);
  assert.equal(isModelUnavailableOutput(''), false);
});

test('rankModels deduplicates ids, ignores invalid ids and sorts by score', () => {
  const ranked = rankModels([
    { id: 'opencode/deepseek-v4.1-flash-free', isFree: true },
    { id: 'opencode/deepseek-v4.1-flash-free', isFree: true },
    { id: '' },
    { id: '-bad' },
    { id: 'opencode/nemotron-3.5-super-vl-free', isFree: true },
    'opencode/big-pickle'
  ]);
  assert.equal(ranked.length, 3);
  const ids = ranked.map((item) => item.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], 'opencode/nemotron-3.5-super-vl-free');
  for (let i = 1; i < ranked.length; i += 1) {
    assert.ok(ranked[i - 1].score >= ranked[i].score);
  }
  assert.ok(ranked.every((item) => Number.isFinite(item.score)));
});

test('scoreModelIntelligence rewards version and configured providers', () => {
  const older = scoreModelIntelligence({ id: 'acme/coder-v1' });
  const newer = scoreModelIntelligence({ id: 'acme/coder-v2' });
  assert.ok(newer > older);
  const configured = scoreModelIntelligence({ id: 'acme/coder-v2', providerConfigured: true });
  assert.equal(configured, newer + 6);
});

test('selectDefaultModel keeps the current model within the upgrade threshold', () => {
  const models = [
    { id: 'acme/coder-v1', isFree: false },
    { id: 'acme/coder-v1-free', isFree: true }
  ];
  const result = selectDefaultModel(models, { currentDefault: 'acme/coder-v1' });
  assert.equal(result.defaultModel, 'acme/coder-v1');
  assert.equal(result.action, 'kept');
  assert.equal(result.reason, 'current_within_threshold');
  assert.deepEqual(result.fallbackModels, ['acme/coder-v1-free']);
});

test('selectDefaultModel upgrades to a clearly better model and orders fallbacks', () => {
  const models = [
    { id: 'opencode/deepseek-v4.1-flash-free', isFree: true },
    { id: 'opencode/nemotron-3.5-super-vl-free', isFree: true },
    { id: 'opencode/big-pickle', isFree: false }
  ];
  const result = selectDefaultModel(models, { currentDefault: 'opencode/deepseek-v4.1-flash-free' });
  assert.equal(result.defaultModel, 'opencode/nemotron-3.5-super-vl-free');
  assert.equal(result.action, 'upgraded');
  assert.match(result.reason, /^upgraded_by_/);
  assert.equal(result.fallbackModels[0], 'opencode/deepseek-v4.1-flash-free');
  assert.ok(!result.fallbackModels.includes(result.defaultModel));
});

test('selectDefaultModel replaces a missing default and prefers best ranked model', () => {
  const result = selectDefaultModel(
    [{ id: 'opencode/big-pickle' }, { id: 'opencode/deepseek-v4.1-flash-free', isFree: true }],
    { currentDefault: 'opencode/removed-model' }
  );
  assert.equal(result.defaultModel, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(result.action, 'replaced');
  assert.equal(result.reason, 'current_unavailable');
  assert.equal(result.previousDefaultModel, 'opencode/removed-model');
});

test('selectDefaultModel falls back cleanly when catalog is empty', () => {
  const result = selectDefaultModel([], { currentDefault: 'opencode/custom' });
  assert.equal(result.defaultModel, 'opencode/custom');
  assert.deepEqual(result.fallbackModels, []);
  assert.equal(result.action, 'fallback');
  assert.equal(result.reason, 'no_models');

  const fallbackOnly = selectDefaultModel([], { currentDefault: '' });
  assert.equal(fallbackOnly.defaultModel, DEFAULT_FALLBACK_MODEL);
});

test('buildSyncedCatalog selects, ranks fallbacks and records selection metadata', () => {
  const catalog = buildSyncedCatalog({
    existing: {
      version: 1,
      defaultModel: 'opencode/deepseek-v4.1-flash-free',
      defaultAgent: 'build',
      configuredProviders: ['opencode'],
      models: [{ id: 'opencode/deepseek-v4.1-flash-free', isFree: true }],
      agents: [{ id: 'build', name: 'Build' }]
    },
    models: [
      { id: 'opencode/deepseek-v4.1-flash-free', isFree: true },
      { id: 'opencode/nemotron-3.5-super-vl-free', isFree: true },
      { id: 'opencode/big-pickle', isFree: false }
    ],
    agents: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }],
    cliVersion: '2.7.0',
    configuredProviders: ['opencode', 'openai'],
    syncId: 'sync-1',
    updatedAt: '2026-12-31T00:00:00.000Z',
    defaultAgent: 'build',
    fallbackDefault: 'opencode/fallback'
  });
  assert.equal(catalog.defaultModel, 'opencode/nemotron-3.5-super-vl-free');
  assert.deepEqual(catalog.fallbackModels, ['opencode/deepseek-v4.1-flash-free', 'opencode/big-pickle']);
  assert.deepEqual(catalog.configuredProviders, ['opencode', 'openai']);
  assert.deepEqual(catalog.agents.map((item) => item.id), ['build', 'plan']);
  assert.equal(catalog.syncId, 'sync-1');
  assert.equal(catalog.cliVersion, '2.7.0');
  assert.equal(catalog.lastSyncError, null);
  assert.equal(catalog.modelSelection.action, 'upgraded');
  assert.equal(catalog.modelSelection.previousDefaultModel, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(catalog.modelSelection.threshold, 8);
});

test('buildSyncedCatalog keeps a current default within threshold and fills fallbacks', () => {
  const catalog = buildSyncedCatalog({
    existing: { defaultModel: 'acme/coder-v1' },
    models: [
      { id: 'acme/coder-v1' },
      { id: 'acme/coder-v1-free', isFree: true }
    ],
    syncId: 'sync-2',
    updatedAt: '2026-12-31T00:00:00.000Z'
  });
  assert.equal(catalog.defaultModel, 'acme/coder-v1');
  assert.deepEqual(catalog.fallbackModels, ['acme/coder-v1-free']);
  assert.equal(catalog.modelSelection.action, 'kept');
  assert.equal(catalog.modelSelection.reason, 'current_within_threshold');
});

test('buildSyncedCatalog replaces a missing default and preserves models on failed discovery', () => {
  const replaced = buildSyncedCatalog({
    existing: { defaultModel: 'opencode/removed-model' },
    models: [{ id: 'opencode/deepseek-v4.1-flash-free', isFree: true }],
    syncId: 'sync-3',
    updatedAt: '2026-12-31T00:00:00.000Z'
  });
  assert.equal(replaced.defaultModel, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(replaced.modelSelection.action, 'replaced');
  assert.equal(replaced.modelSelection.reason, 'current_unavailable');

  const preserved = buildSyncedCatalog({
    existing: {
      version: 2,
      syncId: 'old-sync',
      cliVersion: '2.6.7',
      defaultModel: 'opencode/deepseek-v4.1-flash-free',
      defaultAgent: 'build',
      configuredProviders: ['opencode'],
      models: [{ id: 'opencode/deepseek-v4.1-flash-free', isFree: true }],
      agents: [{ id: 'build', name: 'Build' }],
      extraField: 'keep-me'
    },
    models: [],
    agents: [],
    cliVersion: '',
    configuredProviders: ['openai'],
    syncId: 'sync-4',
    updatedAt: '2026-12-31T00:00:00.000Z',
    lastSyncError: 'opencode models вернул 0 моделей'
  });
  assert.equal(preserved.syncId, 'sync-4');
  assert.equal(preserved.version, 2);
  assert.equal(preserved.cliVersion, '2.6.7');
  assert.equal(preserved.extraField, 'keep-me');
  assert.deepEqual(preserved.configuredProviders, ['opencode']);
  assert.deepEqual(preserved.models.map((item) => item.id), ['opencode/deepseek-v4.1-flash-free']);
  assert.deepEqual(preserved.fallbackModels, []);
  assert.deepEqual(preserved.agents.map((item) => item.id), ['build']);
  assert.equal(preserved.lastSyncError, 'opencode models вернул 0 моделей');

  const empty = buildSyncedCatalog({
    existing: null,
    models: [],
    fallbackDefault: 'opencode/custom-fallback',
    updatedAt: '2026-12-31T00:00:00.000Z'
  });
  assert.equal(empty.defaultModel, 'opencode/custom-fallback');
  assert.deepEqual(empty.fallbackModels, []);
  assert.equal(empty.modelSelection.action, 'fallback');
  assert.equal(empty.defaultAgent, 'build');
});

test('buildModelCandidates puts a requested available model first', () => {
  const models = [
    { id: 'opencode/deepseek-v4.1-flash-free', isFree: true },
    { id: 'opencode/big-pickle' }
  ];
  const chain = buildModelCandidates({
    catalogModels: models,
    requestedModel: 'opencode/big-pickle',
    catalogDefault: 'opencode/deepseek-v4.1-flash-free',
    fallbackModels: ['opencode/missing-model']
  });
  assert.equal(chain.model, 'opencode/big-pickle');
  assert.deepEqual(chain.candidates, ['opencode/big-pickle', 'opencode/deepseek-v4.1-flash-free']);
  assert.equal(chain.missingRequested, false);
  assert.equal(chain.fallbackFrom, '');
});

test('buildModelCandidates replaces a requested model missing from the catalog', () => {
  const chain = buildModelCandidates({
    catalogModels: [{ id: 'opencode/deepseek-v4.1-flash-free', isFree: true }],
    requestedModel: 'opencode/removed-model',
    catalogDefault: 'opencode/deepseek-v4.1-flash-free',
    fallbackDefault: 'opencode/fallback-default'
  });
  assert.equal(chain.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(chain.missingRequested, true);
  assert.equal(chain.requestedModel, 'opencode/removed-model');
  assert.equal(chain.fallbackFrom, 'opencode/removed-model');
  assert.ok(!chain.candidates.includes('opencode/removed-model'));
});

test('buildModelCandidates works without a catalog and filters invalid ids', () => {
  const requested = buildModelCandidates({ requestedModel: 'opencode/deepseek-v4.1-flash-free' });
  assert.equal(requested.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(requested.candidates[0], 'opencode/deepseek-v4.1-flash-free');

  const fallback = buildModelCandidates({ requestedModel: '--invalid--' });
  assert.equal(fallback.model, DEFAULT_FALLBACK_MODEL);
  assert.deepEqual(fallback.candidates, [DEFAULT_FALLBACK_MODEL]);
});

test('parseReviewVerdict accepts standard, Russian, ANSI and JSON verdicts', () => {
  assert.deepEqual(
    parseReviewVerdict('some log\nVERDICT: PASS\n'),
    { parsed: true, pass: true, detail: 'PASS' }
  );
  assert.equal(parseReviewVerdict('ВЕРДИКТ: ПРОВАЛ: тесты не добавлены').pass, false);
  assert.equal(parseReviewVerdict('\u001b[32mVERDICT: PASS\u001b[0m').pass, true);
  assert.equal(parseReviewVerdict('VERDICT: FAIL: first\nVERDICT: PASS: second').pass, true);
  assert.equal(parseReviewVerdict('{"verdict":"fail","reason":"bad diff"}').pass, false);
  assert.equal(parseReviewVerdict('{"verdict":"pass","reason":"ok"}').pass, true);
  assert.equal(parseReviewVerdict('').parsed, false);
  assert.equal(parseReviewVerdict('').pass, false);
});

test('formatIterationHistory summarizes empty and populated rounds', () => {
  assert.equal(formatIterationHistory([]), 'Пока нет предыдущих раундов.');
  const text = formatIterationHistory([
    {
      round: 1,
      stage: 'review',
      status: 'review_failed',
      model: 'opencode/deepseek-v4.1-flash-free',
      changedFiles: ['README.md', 'scripts/self-improve-lib.mjs'],
      checksSummary: 'Все проверки пройдены (4)',
      reviewDetail: 'VERDICT: FAIL',
      failure: 'Не хватает теста'
    }
  ]);
  assert.match(text, /Раунд 1 \(review\): статус review_failed/);
  assert.match(text, /Модель: opencode\/deepseek-v4\.1-flash-free/);
  assert.match(text, /Изменённые файлы: README\.md, scripts\/self-improve-lib\.mjs/);
  assert.match(text, /Что исправить: Не хватает теста/);
});

test('buildIterationFixPrompt embeds failure, history, original task and scope', () => {
  const prompt = buildIterationFixPrompt({
    task: { requestId: 'req-1', selfImprove: true, prompt: 'Улучши проверки' },
    failure: { stage: 'tests', errorType: 'verification_failed', errorSnippet: 'python tests failed' },
    history: [{ round: 1, status: 'checks_failed', failure: 'boom' }],
    round: 2,
    maxRounds: 3,
    scopeRules: SELF_IMPROVE_SCOPE_RULES
  });
  assert.match(prompt, /РЕЖИМ РАБОТЫ: ИСПРАВЛЕНИЕ ПО ИТОГАМ ПРОВЕРКИ/);
  assert.match(prompt, /Текущий раунд исправления 2 из 3/);
  assert.match(prompt, /python tests failed/);
  assert.match(prompt, /Раунд 1/);
  assert.match(prompt, /Улучши проверки/);
  assert.match(prompt, /"id": "req-1"/);
  assert.ok(prompt.includes(SELF_IMPROVE_SCOPE_RULES));

  const selfImproveOnly = buildIterationFixPrompt({
    task: { requestId: 'req-2', selfImprove: true, prompt: '' },
    failure: { stage: 'review', errorSnippet: 'verdict fail' }
  });
  assert.match(selfImproveOnly, /ежедневное автономное улучшение/i);
});

test('buildReviewPrompt contains task, checks and strict verdict instructions', () => {
  const prompt = buildReviewPrompt({
    taskPrompt: 'Сделай полезное улучшение',
    reply: { status: 'ok', reply: 'Готово' },
    diffStat: '1 file changed',
    diff: 'diff --git a/x b/x',
    log: 'abcdef commit',
    checks: { checks: [{ name: 'node --test', ok: true }] },
    baseBranch: 'main'
  });
  assert.match(prompt, /НЕЗАВИСИМАЯ ПРОВЕРКА/);
  assert.match(prompt, /Сделай полезное улучшение/);
  assert.match(prompt, /PASS node --test/);
  assert.match(prompt, /VERDICT: PASS/);
  assert.match(prompt, /VERDICT: FAIL/);
});
