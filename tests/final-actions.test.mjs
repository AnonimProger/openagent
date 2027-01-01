import test from 'node:test';
import assert from 'node:assert/strict';

import * as action from '../functions/api/final/action.js';
import * as shared from '../functions/api/final/_shared.js';

const ENV = {
  ADMIN_SECRET: 'test-secret',
  GITHUB_OWNER: 'org',
  GITHUB_REPO: 'repo',
  GITHUB_BRANCH: 'main'
};

const CONFIG = {
  rubrics: [{ id: 'market_fintech', label: 'Рынок и финтех' }]
};

function makeState() {
  return { seenUrls: [], telegramLastIds: {}, publishedPosts: [], slots: {} };
}

function baseItem(overrides = {}) {
  const { post: postOverrides, ...rest } = overrides;
  const headline = overrides.headline || 'Пост';
  return {
    id: 'manual-1',
    status: 'draft',
    origin: 'manual',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    headline,
    text: 'Текст',
    rubric: 'market_fintech',
    visualFormat: 'plain_text',
    post: {
      post_html: '<b>Текст</b>',
      rubric: 'market_fintech',
      visual_format: 'plain_text',
      source_urls: [],
      cover: { headline },
      ...(postOverrides || {})
    },
    history: [],
    ...rest
  };
}

async function postAction(payload, options = {}) {
  const store = {
    version: 1,
    updatedAt: null,
    settings: {},
    items: options.items || []
  };
  const state = options.state || makeState();
  const config = options.config || CONFIG;
  const fixtures = {
    'fintech_bot/panel_store.json': store,
    'fintech_bot/state.json': state,
    'fintech_bot/config.json': config
  };
  let savedStore = null;
  let savedState = null;
  let putCount = 0;
  const originalFetch = globalThis.fetch;
  const token = (await shared.createSessionToken(ENV)).token;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const pathname = decodeURIComponent(url.pathname);
    const marker = '/contents/';
    const index = pathname.indexOf(marker);
    const repoPath = index >= 0 ? pathname.slice(index + marker.length) : '';
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'PUT') {
      const body = JSON.parse(init.body || '{}');
      const text = Buffer.from(body.content || '', 'base64').toString('utf8');
      const saved = JSON.parse(text);
      putCount += 1;
      if (repoPath === 'fintech_bot/panel_store.json') savedStore = saved;
      if (repoPath === 'fintech_bot/state.json') savedState = saved;
      return new Response(JSON.stringify({
        content: { sha: 'new-sha' },
        commit: { html_url: 'https://example.test/commit' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (Object.prototype.hasOwnProperty.call(fixtures, repoPath)) {
      return new Response(JSON.stringify({
        content: Buffer.from(JSON.stringify(fixtures[repoPath]), 'utf8').toString('base64'),
        encoding: 'base64',
        sha: 'fixture-sha'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const res = await action.onRequestPost({
      request: new Request('https://example.test/api/final/action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `final_session=${token}`
        },
        body: JSON.stringify(payload)
      }),
      env: ENV
    });
    return { status: res.status, body: await res.json(), savedStore, savedState, putCount };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('queue_item clears stale queue and publication failure metadata', async () => {
  const item = baseItem({
    status: 'failed',
    publishAttempts: 3,
    lastError: 'Проверка качества не пройдена',
    lastErrorAt: '2027-01-01T01:00:00.000Z',
    errorType: 'quality_gate',
    qualityGate: { ok: false, reason: 'verifier_passed=false' },
    queueState: 'unknown_slot',
    queueReason: 'Слот не найден в контент-плане',
    queueDeltaMinutes: 42
  });
  const result = await postAction({
    action: 'queue_item',
    itemId: item.id,
    scheduledFor: '2099-05-01T10:15:00.000Z'
  }, { items: [item] });

  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.putCount, 1);
  const saved = result.savedStore.items[0];
  assert.equal(saved.status, 'queued');
  assert.equal(saved.slotKey, '2099-05-01:manual-1');
  assert.equal(saved.scheduledFor, '2099-05-01T10:15:00.000Z');
  assert.equal(saved.publishAttempts, 0);
  assert.equal(saved.lastError, null);
  for (const key of [
    'lastErrorAt',
    'errorType',
    'qualityGate',
    'queueState',
    'queueReason',
    'queueDeltaMinutes'
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(saved, key), false, key);
  }
  assert.match(saved.statusReason, /^В очереди на /);
  assert.equal(saved.history.at(-1).status, 'queued');
});

test('unqueue_item and skip_item clear stale queue diagnostics', async () => {
  const queued = baseItem({
    status: 'queued',
    slotKey: '2026-12-21:mon_morning',
    slotLabel: 'mon_morning',
    scheduledFor: '2026-12-21T05:45:00.000Z',
    queuedFrom: 'panel_manual',
    queueState: 'waiting',
    queueReason: 'Ожидает слот',
    queueDeltaMinutes: -30
  });
  const unqueued = await postAction({
    action: 'unqueue_item',
    itemId: queued.id
  }, { items: [queued] });
  assert.equal(unqueued.status, 200);
  assert.equal(unqueued.body.ok, true);
  const unqueuedItem = unqueued.savedStore.items[0];
  assert.equal(unqueuedItem.status, 'draft');
  assert.equal(unqueuedItem.queuedFrom, null);
  for (const key of [
    'slotKey',
    'slotLabel',
    'scheduledFor',
    'queueState',
    'queueReason',
    'queueDeltaMinutes'
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(unqueuedItem, key), false, key);
  }

  const toSkip = baseItem({
    status: 'queued',
    slotKey: '2099-01-01:custom',
    slotLabel: 'custom',
    scheduledFor: '2099-01-01T10:00:00.000Z',
    queueState: 'waiting',
    queueReason: 'Ожидает слот',
    queueDeltaMinutes: -15
  });
  const skipped = await postAction({
    action: 'skip_item',
    itemId: toSkip.id,
    reason: 'Не подходит'
  }, { items: [toSkip] });
  assert.equal(skipped.status, 200);
  assert.equal(skipped.body.ok, true);
  const skippedItem = skipped.savedStore.items[0];
  assert.equal(skippedItem.status, 'skipped');
  for (const key of ['queueState', 'queueReason', 'queueDeltaMinutes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(skippedItem, key), false, key);
  }
  assert.equal(skipped.savedState.slots['2099-01-01:custom'].status, 'skipped');
});

test('edit_item reschedule clears stale queue evaluation and enforces text limit', async () => {
  const queued = baseItem({
    status: 'queued',
    slotKey: '2099-01-01:old',
    slotLabel: 'old',
    scheduledFor: '2099-01-01T10:00:00.000Z',
    queueState: 'waiting',
    queueReason: 'Ожидает слот',
    queueDeltaMinutes: -20
  });
  const rescheduled = await postAction({
    action: 'edit_item',
    itemId: queued.id,
    scheduledFor: '2099-05-02T11:00:00.000Z'
  }, { items: [queued] });
  assert.equal(rescheduled.status, 200);
  assert.equal(rescheduled.body.ok, true);
  const moved = rescheduled.savedStore.items[0];
  assert.equal(moved.status, 'queued');
  assert.equal(moved.slotKey, '2099-05-02:manual-1');
  assert.equal(moved.scheduledFor, '2099-05-02T11:00:00.000Z');
  for (const key of ['queueState', 'queueReason', 'queueDeltaMinutes']) {
    assert.equal(Object.prototype.hasOwnProperty.call(moved, key), false, key);
  }

  const draft = baseItem();
  const tooLong = await postAction({
    action: 'edit_item',
    itemId: draft.id,
    text: 'a'.repeat(4097)
  }, { items: [draft] });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body.ok, false);
  assert.match(tooLong.body.error, /4096/);
  assert.equal(tooLong.putCount, 0);
  assert.equal(tooLong.savedStore, null);
});

test('create_manual enforces 4096 visible characters and ignores HTML markup', async () => {
  const rejected = await postAction({
    action: 'create_manual',
    headline: 'Слишком длинный',
    text: 'a'.repeat(4097)
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.ok, false);
  assert.match(rejected.body.error, /4096/);
  assert.equal(rejected.putCount, 0);
  assert.equal(rejected.savedStore, null);

  const accepted = await postAction({
    action: 'create_manual',
    headline: 'Ровно лимит',
    text_html: `<b>${'a'.repeat(4096)}</b>`
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.ok, true);
  assert.equal(accepted.putCount, 1);
  const created = accepted.savedStore.items[0];
  assert.equal(created.text.length, 4096);
  assert.equal(created.post.post_html, `<b>${'a'.repeat(4096)}</b>`);
});
