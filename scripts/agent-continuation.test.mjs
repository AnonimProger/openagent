import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildContinuationPayload,
  continuationDecision,
  normalizeTaskMetadata,
  parseContinuationConfig,
  selectNewestByRequest
} from './agent-continuation.mjs';

const MINUTE = 60000;
const NOW = Date.parse('2026-12-29T12:00:00.000Z');

function iso(minutesAgo) {
  return new Date(NOW - minutesAgo * MINUTE).toISOString();
}

test('parseContinuationConfig uses safe defaults and parses overrides', () => {
  const defaults = parseContinuationConfig({});
  assert.equal(defaults.retryDelayMs, 15 * MINUTE);
  assert.equal(defaults.staleMs, 60 * MINUTE);
  assert.equal(defaults.maxPerRun, 3);
  assert.equal(defaults.maxCount, 3);
  assert.equal(defaults.maxAttempts, 12);
  assert.equal(defaults.dryRun, false);

  const custom = parseContinuationConfig({
    CONTINUATION_RETRY_DELAY_MINUTES: '5',
    CONTINUATION_STALE_MINUTES: '30',
    CONTINUATION_MAX_PER_RUN: '2',
    CONTINUATION_MAX_COUNT: '4',
    CONTINUATION_MAX_ATTEMPTS: '9',
    CONTINUATION_DRY_RUN: 'true',
    GITHUB_BRANCH: 'trunk'
  });
  assert.equal(custom.retryDelayMs, 5 * MINUTE);
  assert.equal(custom.staleMs, 30 * MINUTE);
  assert.equal(custom.maxPerRun, 2);
  assert.equal(custom.maxCount, 4);
  assert.equal(custom.maxAttempts, 9);
  assert.equal(custom.dryRun, true);
  assert.equal(custom.mainBranch, 'trunk');
});

test('normalizeTaskMetadata sanitizes counters, mode and branch', () => {
  assert.equal(normalizeTaskMetadata(null, 'openagent/x'), null);
  assert.equal(normalizeTaskMetadata([], 'openagent/x'), null);

  const meta = normalizeTaskMetadata({
    requestId: 42,
    continuationCount: '2',
    attempts: '-3',
    maxContinuations: '5',
    maxAttempts: 0,
    mode: 'chat',
    status: ' FAILED ',
    selfImprove: 1
  }, 'openagent/test');
  assert.equal(meta.branch, 'openagent/test');
  assert.equal(meta.requestId, '42');
  assert.equal(meta.continuations, 2);
  assert.equal(meta.attempts, 0);
  assert.equal(meta.maxContinuations, 5);
  assert.equal(meta.maxAttempts, 1);
  assert.equal(meta.mode, 'chat');
  assert.equal(meta.status, 'failed');
  assert.equal(meta.selfImprove, true);
  assert.equal(meta.prompt, '');
});

test('continuationDecision rejects non-eligible tasks and budgets', () => {
  assert.deepEqual(
    continuationDecision(null, 'openagent/a', NOW, {}),
    { eligible: false, reason: 'no_metadata' }
  );
  assert.equal(
    continuationDecision({ status: 'failed', prompt: 'x' }, 'main', NOW, {}).reason,
    'not_openagent_branch'
  );
  assert.equal(
    continuationDecision({ status: 'merged', prompt: 'x' }, 'openagent/a', NOW, {}).reason,
    'terminal_status'
  );
  assert.equal(
    continuationDecision({ status: 'failed', mode: 'chat', prompt: 'x' }, 'openagent/a', NOW, {}).reason,
    'chat_task'
  );
  assert.equal(
    continuationDecision({ status: 'failed', mode: 'edit', prompt: '  ' }, 'openagent/a', NOW, {}).reason,
    'empty_task'
  );

  const exhausted = continuationDecision(
    { status: 'failed', prompt: 'x', continuations: 3, attempts: 1 },
    'openagent/a',
    NOW,
    {}
  );
  assert.equal(exhausted.eligible, false);
  assert.equal(exhausted.reason, 'continuation_budget_exhausted');

  const attempts = continuationDecision(
    { status: 'failed', prompt: 'x', continuations: 0, attempts: 12 },
    'openagent/a',
    NOW,
    {}
  );
  assert.equal(attempts.eligible, false);
  assert.equal(attempts.reason, 'attempt_budget_exhausted');
});

test('continuationDecision respects retry delay for failed tasks', () => {
  const waiting = continuationDecision(
    { status: 'error', prompt: 'x', lastFailedAt: iso(5), attempts: 1, continuations: 0 },
    'openagent/a',
    NOW,
    { retryDelayMs: 15 * MINUTE, maxAttempts: 12, maxCount: 3 }
  );
  assert.equal(waiting.eligible, false);
  assert.equal(waiting.reason, 'retry_delay');
  assert.equal(waiting.waitMs, 10 * MINUTE);

  const ready = continuationDecision(
    { status: 'timeout', prompt: 'x', lastFailedAt: iso(20), attempts: 1, continuations: 0 },
    'openagent/a',
    NOW,
    { retryDelayMs: 15 * MINUTE, maxAttempts: 12, maxCount: 3 }
  );
  assert.equal(ready.eligible, true);
  assert.equal(ready.reason, 'failed_retry');
});

test('continuationDecision retries abandoned work only after stale timeout', () => {
  const active = continuationDecision(
    { status: 'running', prompt: 'x', lastAttemptAt: iso(10), attempts: 1, continuations: 0 },
    'openagent/a',
    NOW,
    { retryDelayMs: 15 * MINUTE, staleMs: 60 * MINUTE, maxAttempts: 12, maxCount: 3 }
  );
  assert.equal(active.eligible, false);
  assert.equal(active.reason, 'active_or_stale_wait');
  assert.equal(active.waitMs, 50 * MINUTE);

  const abandoned = continuationDecision(
    { status: 'dispatched', prompt: 'x', lastDispatchedAt: iso(90), attempts: 1, continuations: 0 },
    'openagent/a',
    NOW,
    { retryDelayMs: 15 * MINUTE, staleMs: 60 * MINUTE, maxAttempts: 12, maxCount: 3 }
  );
  assert.equal(abandoned.eligible, true);
  assert.equal(abandoned.reason, 'abandoned_retry');

  const unknown = continuationDecision(
    { status: 'mystery', prompt: 'x' },
    'openagent/a',
    NOW,
    {}
  );
  assert.equal(unknown.eligible, false);
  assert.equal(unknown.reason, 'unknown_status');
});

test('buildContinuationPayload increments continuation and preserves task options', () => {
  const payload = buildContinuationPayload(
    {
      requestId: 'req-1',
      prompt: 'Почини проверки',
      status: 'failed',
      continuations: 1,
      model: 'opencode/deepseek-v4.1-flash-free',
      agent: 'build',
      forceUpgrade: true,
      source: 'website-chat'
    },
    'openagent/self-improve-req-1-1-a1',
    {},
    NOW
  );
  assert.equal(payload.mode, 'edit');
  assert.equal(payload.requestId, 'req-1');
  assert.equal(payload.resumeBranch, 'openagent/self-improve-req-1-1-a1');
  assert.equal(payload.continuation, true);
  assert.equal(payload.continuationId, 'req-1-c2');
  assert.equal(payload.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(payload.agent, 'build');
  assert.equal(payload.forceUpgrade, true);
  assert.equal(payload.source, 'website-chat');
  assert.equal(payload.dispatchedAt, new Date(NOW).toISOString());

  assert.equal(buildContinuationPayload(null, 'openagent/x', {}, NOW), null);
});

test('selectNewestByRequest keeps the newest branch per request id', () => {
  const selected = selectNewestByRequest([
    { requestId: 'req-1', branch: 'openagent/a', updatedAt: iso(30), attempts: 1, continuations: 0 },
    { requestId: 'req-1', branch: 'openagent/b', updatedAt: iso(10), attempts: 1, continuations: 0 },
    { updatedAt: iso(5), branch: 'openagent/no-id', attempts: 1, continuations: 0 },
    { requestId: 'req-2', branch: 'openagent/c', updatedAt: iso(10), attempts: 2, continuations: 0 },
    { requestId: 'req-2', branch: 'openagent/d', updatedAt: iso(10), attempts: 1, continuations: 0 }
  ]);
  assert.deepEqual(selected.map((item) => item.branch).sort(), [
    'openagent/b',
    'openagent/c',
    'openagent/no-id'
  ]);

  const continuationsTieBreak = selectNewestByRequest([
    { requestId: 'req-3', branch: 'openagent/e', updatedAt: iso(10), attempts: 1, continuations: 0 },
    { requestId: 'req-3', branch: 'openagent/f', updatedAt: iso(10), attempts: 1, continuations: 2 }
  ]);
  assert.equal(continuationsTieBreak[0].branch, 'openagent/f');
});
