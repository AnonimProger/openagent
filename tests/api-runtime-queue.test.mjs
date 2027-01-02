import test from 'node:test';
import assert from 'node:assert/strict';

import * as statusApi from '../functions/api/status.js';
import * as cancelApi from '../functions/api/cancel.js';

const ENV = {
  ADMIN_SECRET: 'test-secret',
  GITHUB_OWNER: 'org',
  GITHUB_REPO: 'repo',
  GITHUB_BRANCH: 'main'
};

const QUEUE_ISSUE = {
  number: 55,
  title: '[OpenAgent Runtime Queue]'
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function queueBody(state) {
  return `Служебный issue.\n\n<!-- OPENAGENT_STATE:${JSON.stringify(state)} -->`;
}

function statusRequest(query) {
  return new Request(`https://example.test/api/status?${query}`, {
    headers: { Authorization: `Bearer ${ENV.ADMIN_SECRET}` }
  });
}

test('status reports a task queued behind a busy warm runner without foreign steps or replies', async () => {
  const originalFetch = globalThis.fetch;
  let jobsCalls = 0;
  let replyCalls = 0;
  const run = {
    id: 777,
    status: 'in_progress',
    conclusion: null,
    html_url: 'https://example.test/runs/777',
    created_at: '2027-01-02T10:00:00.000Z',
    run_started_at: '2027-01-02T10:00:05.000Z',
    updated_at: '2027-01-02T10:01:00.000Z'
  };
  const runnerState = {
    state: 'busy',
    runId: 777,
    activeRequestId: 'req-active',
    warmUntil: '2099-01-01T00:00:00.000Z'
  };

  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/repos/org/repo/actions/runs/777') return jsonResponse(run);
    if (url.pathname === '/repos/org/repo/actions/runs/888') {
      return jsonResponse({ ...run, id: 888, html_url: 'https://example.test/runs/888' });
    }
    if (url.pathname === '/repos/org/repo/issues') {
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(runnerState) }]);
    }
    if (/^\/repos\/org\/repo\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
      jobsCalls += 1;
      return jsonResponse({
        jobs: [{
          name: 'attempt_1',
          status: 'in_progress',
          steps: [{ number: 1, name: 'Run agent', status: 'in_progress' }]
        }]
      });
    }
    if (url.pathname === '/repos/org/repo/contents/last_reply.json') {
      replyCalls += 1;
      return new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const queuedRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-waiting&mode=edit&runId=777'),
      env: ENV
    });
    assert.equal(queuedRes.status, 200);
    const queued = await queuedRes.json();
    assert.equal(queued.state, 'queued');
    assert.equal(queued.status, 'queued');
    assert.equal(queued.runId, 777);
    assert.equal(queued.attempt.current, 1);
    assert.equal(queued.currentStep, null);
    assert.deepEqual(queued.steps, []);
    assert.equal(queued.replyReady, false);
    assert.equal(queued.reply, null);
    assert.equal(queued.warmSession.state, 'busy');
    assert.equal(queued.warmSession.activeRequestId, 'req-active');
    assert.equal(queued.warmSession.runId, 777);
    assert.equal(jobsCalls, 0);
    assert.equal(replyCalls, 0);

    const activeRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-active&mode=edit&runId=777'),
      env: ENV
    });
    assert.equal(activeRes.status, 200);
    const active = await activeRes.json();
    assert.equal(active.state, 'in_progress');
    assert.equal(active.currentStep.name, 'Run agent');
    assert.equal(active.steps.length, 1);
    assert.equal(jobsCalls, 1);

    const otherRunRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-other-run&mode=edit&runId=888'),
      env: ENV
    });
    assert.equal(otherRunRes.status, 200);
    const otherRun = await otherRunRes.json();
    assert.equal(otherRun.state, 'in_progress');
    assert.equal(otherRun.replyReady, false);
    assert.equal(jobsCalls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function postCancel(payload, options = {}) {
  const originalFetch = globalThis.fetch;
  const comments = [];
  const cancelledRuns = [];
  const state = options.state || null;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    const method = String(init.method || 'GET').toUpperCase();
    if (url.pathname === '/repos/org/repo/issues' && method === 'GET') {
      if (!state) return jsonResponse([]);
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(state) }]);
    }
    if (url.pathname === '/repos/org/repo/issues/55/comments' && method === 'POST') {
      const body = JSON.parse(init.body || '{}');
      comments.push(String(body.body || ''));
      return jsonResponse({ id: comments.length }, 201);
    }
    const cancelMatch = /^\/repos\/org\/repo\/actions\/runs\/(\d+)\/cancel$/.exec(url.pathname);
    if (cancelMatch && method === 'POST') {
      cancelledRuns.push(Number(cancelMatch[1]));
      return new Response('', { status: 202 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const res = await cancelApi.onRequestPost({
      request: new Request('https://example.test/api/cancel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${ENV.ADMIN_SECRET}`
        },
        body: JSON.stringify({ action: 'cancel_message', ...payload })
      }),
      env: ENV
    });
    return { status: res.status, body: await res.json(), comments, cancelledRuns };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('auto cancel posts a request-scoped marker for active and queued tasks', async () => {
  const busy = { state: 'busy', runId: 777, activeRequestId: 'req-active' };

  const queued = await postCancel({ requestId: 'req-waiting' }, { state: busy });
  assert.equal(queued.status, 200);
  assert.equal(queued.body.ok, true);
  assert.equal(queued.body.mode, 'pending');
  assert.equal(queued.body.via, 'comment');
  assert.equal(queued.body.runId, 777);
  assert.equal(queued.comments.length, 1);
  assert.match(queued.comments[0], /OPENAGENT_ABORT/);
  assert.match(queued.comments[0], /"requestId":"req-waiting"/);
  assert.equal(queued.cancelledRuns.length, 0);

  const active = await postCancel({ requestId: 'req-active' }, { state: busy });
  assert.equal(active.status, 200);
  assert.equal(active.body.mode, 'soft');
  assert.equal(active.body.via, 'comment');
  assert.equal(active.comments.length, 1);
  assert.match(active.comments[0], /"requestId":"req-active"/);
  assert.equal(active.cancelledRuns.length, 0);

  const warm = await postCancel(
    { requestId: 'req-warm' },
    { state: { state: 'warm', runId: 777, activeRequestId: null } }
  );
  assert.equal(warm.status, 200);
  assert.equal(warm.body.mode, 'pending');
  assert.equal(warm.body.via, 'comment');
  assert.equal(warm.comments.length, 1);
  assert.equal(warm.cancelledRuns.length, 0);
});

test('explicit hard cancel still cancels the workflow run directly', async () => {
  const hard = await postCancel({ requestId: 'req-active', cancelMode: 'hard', runId: 999 });
  assert.equal(hard.status, 200);
  assert.equal(hard.body.ok, true);
  assert.equal(hard.body.mode, 'hard');
  assert.equal(hard.body.via, 'cancel_run');
  assert.equal(hard.body.runId, 999);
  assert.deepEqual(hard.cancelledRuns, [999]);
  assert.equal(hard.comments.length, 0);
});
