import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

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
  let commentCalls = 0;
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
    if (url.pathname === '/repos/org/repo/issues/55/comments') {
      commentCalls += 1;
      return jsonResponse([
        {
          id: 1,
          body: '<!-- OPENAGENT_TASK:{"requestId":"req-waiting","mode":"edit","prompt":"wait"} -->',
          reactions: { total_count: 0 }
        },
        {
          id: 2,
          body: '<!-- OPENAGENT_TASK:{"requestId":"req-active","mode":"edit","prompt":"run"} -->',
          reactions: { total_count: 1, eyes: 1 }
        }
      ]);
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
    assert.equal(replyCalls, 1);
    assert.equal(commentCalls, 1);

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

test('status does not keep completed or inactive runs queued behind stale warm state', async () => {
  const originalFetch = globalThis.fetch;
  let jobsCalls = 0;
  const completedRun = {
    id: 701,
    status: 'completed',
    conclusion: 'success',
    html_url: 'https://example.test/runs/701',
    created_at: '2027-01-02T10:00:00.000Z',
    run_started_at: '2027-01-02T10:00:05.000Z',
    updated_at: '2027-01-02T10:02:00.000Z'
  };
  const activeRun = {
    ...completedRun,
    id: 702,
    status: 'in_progress',
    conclusion: null,
    updated_at: '2027-01-02T10:01:00.000Z'
  };
  const staleBusy = {
    state: 'busy',
    runId: 701,
    activeRequestId: 'req-active',
    warmUntil: '2099-01-01T00:00:00.000Z'
  };
  const expiredBusy = {
    state: 'busy',
    runId: 702,
    activeRequestId: 'req-active',
    warmUntil: '2000-01-01T00:00:00.000Z'
  };
  let currentRun = completedRun;
  let currentRunnerState = staleBusy;
  let replyBody = {
    id: 'req-waiting',
    mode: 'edit',
    status: 'ok',
    reply: 'Готово'
  };

  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === `/repos/org/repo/actions/runs/${currentRun.id}`) {
      return jsonResponse(currentRun);
    }
    if (url.pathname === '/repos/org/repo/issues') {
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(currentRunnerState) }]);
    }
    if (/^\/repos\/org\/repo\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
      jobsCalls += 1;
      return jsonResponse({
        jobs: [{
          name: 'attempt_1',
          status: currentRun.status === 'completed' ? 'completed' : 'in_progress',
          steps: [{ number: 1, name: 'Run agent', status: currentRun.status === 'completed' ? 'completed' : 'in_progress' }]
        }]
      });
    }
    if (url.pathname === '/repos/org/repo/contents/last_reply.json') {
      return jsonResponse({
        content: Buffer.from(JSON.stringify(replyBody), 'utf8').toString('base64'),
        encoding: 'base64'
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const completedRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-waiting&mode=edit&runId=701'),
      env: ENV
    });
    assert.equal(completedRes.status, 200);
    const completed = await completedRes.json();
    assert.equal(completed.state, 'completed');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.replyReady, true);
    assert.equal(completed.replyData.id, 'req-waiting');
    assert.equal(completed.warmSession.state, 'busy');

    currentRun = activeRun;
    currentRunnerState = expiredBusy;
    const inactiveRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-inactive&mode=edit&runId=702'),
      env: ENV
    });
    assert.equal(inactiveRes.status, 200);
    const inactive = await inactiveRes.json();
    assert.equal(inactive.state, 'in_progress');
    assert.equal(inactive.status, 'in_progress');
    assert.equal(inactive.replyReady, false);
    assert.equal(inactive.warmSession.state, 'busy');
    assert.ok(jobsCalls >= 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('status marks a task queued while a live warm runner is idle before pickup', async () => {
  const originalFetch = globalThis.fetch;
  let jobsCalls = 0;
  let replyCalls = 0;
  let commentCalls = 0;
  const run = {
    id: 703,
    status: 'in_progress',
    conclusion: null,
    html_url: 'https://example.test/runs/703',
    created_at: '2027-01-02T10:00:00.000Z',
    run_started_at: '2027-01-02T10:00:05.000Z',
    updated_at: '2027-01-02T10:01:00.000Z'
  };
  const runnerState = {
    state: 'warm',
    runId: 703,
    activeRequestId: null,
    warmUntil: '2099-01-01T00:00:00.000Z'
  };
  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/repos/org/repo/actions/runs/703') return jsonResponse(run);
    if (url.pathname === '/repos/org/repo/issues') {
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(runnerState) }]);
    }
    if (url.pathname === '/repos/org/repo/issues/55/comments') {
      commentCalls += 1;
      return jsonResponse([
        {
          id: 10,
          body: '<!-- OPENAGENT_TASK:{"requestId":"req-waiting","mode":"edit","prompt":"wait"} -->',
          reactions: { total_count: 0 }
        }
      ]);
    }
    if (/^\/repos\/org\/repo\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
      jobsCalls += 1;
      return jsonResponse({ jobs: [] });
    }
    if (url.pathname === '/repos/org/repo/contents/last_reply.json') {
      replyCalls += 1;
      return new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const res = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-waiting&mode=edit&runId=703'),
      env: ENV
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.state, 'queued');
    assert.equal(body.status, 'queued');
    assert.equal(body.replyReady, false);
    assert.equal(jobsCalls, 0);
    assert.equal(replyCalls, 1);
    assert.equal(commentCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('status returns a matching terminal report even while a warm runner is still alive', async () => {
  const originalFetch = globalThis.fetch;
  const run = {
    id: 704,
    status: 'in_progress',
    conclusion: null,
    html_url: 'https://example.test/runs/704',
    created_at: '2027-01-02T10:00:00.000Z',
    run_started_at: '2027-01-02T10:00:05.000Z',
    updated_at: '2027-01-02T10:01:00.000Z'
  };
  const warmState = {
    state: 'warm',
    runId: 704,
    activeRequestId: null,
    warmUntil: '2099-01-01T00:00:00.000Z'
  };
  let jobsCalls = 0;
  let commentCalls = 0;
  let replyBody = {
    id: 'req-done',
    mode: 'edit',
    status: 'ok',
    reply: 'Готово'
  };

  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/repos/org/repo/actions/runs/704') return jsonResponse(run);
    if (url.pathname === '/repos/org/repo/issues') {
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(warmState) }]);
    }
    if (url.pathname === '/repos/org/repo/issues/55/comments') {
      commentCalls += 1;
      return jsonResponse([
        { id: 20, body: '<!-- OPENAGENT_TASK:{"requestId":"req-done"} -->', reactions: { total_count: 0 } }
      ]);
    }
    if (/^\/repos\/org\/repo\/actions\/runs\/\d+\/jobs$/.test(url.pathname)) {
      jobsCalls += 1;
      return jsonResponse({ jobs: [] });
    }
    if (url.pathname === '/repos/org/repo/contents/last_reply.json') {
      return jsonResponse({
        content: Buffer.from(JSON.stringify(replyBody), 'utf8').toString('base64'),
        encoding: 'base64'
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const doneRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-done&mode=edit&runId=704'),
      env: ENV
    });
    assert.equal(doneRes.status, 200);
    const done = await doneRes.json();
    assert.equal(done.state, 'completed');
    assert.equal(done.status, 'completed');
    assert.equal(done.replyReady, true);
    assert.equal(done.replyData.id, 'req-done');

    replyBody = {
      id: 'req-cancelled',
      mode: 'edit',
      status: 'cancelled',
      reply: 'Задача отменена пользователем.'
    };
    const cancelledRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-cancelled&mode=edit&runId=704'),
      env: ENV
    });
    assert.equal(cancelledRes.status, 200);
    const cancelled = await cancelledRes.json();
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.conclusion, 'cancelled');
    assert.equal(cancelled.replyReady, true);
    assert.equal(cancelled.replyData.id, 'req-cancelled');
    assert.equal(jobsCalls, 0);
    assert.equal(commentCalls, 0);

    replyBody = {
      id: 'req-failed',
      mode: 'edit',
      status: 'error',
      errorType: 'runtime_error',
      attemptsUsed: 3,
      reply: 'Не удалось выполнить задачу.'
    };
    const failedRes = await statusApi.onRequestGet({
      request: statusRequest('requestId=req-failed&mode=edit&runId=704'),
      env: ENV
    });
    assert.equal(failedRes.status, 200);
    const failed = await failedRes.json();
    assert.equal(failed.state, 'failed');
    assert.equal(failed.conclusion, 'failure');
    assert.equal(failed.replyReady, true);
    assert.equal(failed.replyData.id, 'req-failed');
    assert.equal(failed.attempt.current, 3);
    assert.equal(failed.attempt.max, 3);
    assert.equal(jobsCalls, 0);
    assert.equal(commentCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('status does not report queued for stale or already claimed warm tasks', async () => {
  const originalFetch = globalThis.fetch;
  const run = {
    id: 705,
    status: 'in_progress',
    conclusion: null,
    html_url: 'https://example.test/runs/705',
    created_at: '2027-01-02T10:00:00.000Z',
    run_started_at: '2027-01-02T10:00:05.000Z',
    updated_at: '2027-01-02T10:01:00.000Z'
  };
  const warmState = {
    state: 'warm',
    runId: 705,
    activeRequestId: null,
    warmUntil: '2099-01-01T00:00:00.000Z'
  };
  let jobsCalls = 0;

  globalThis.fetch = async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.pathname === '/repos/org/repo/actions/runs/705') return jsonResponse(run);
    if (url.pathname === '/repos/org/repo/issues') {
      return jsonResponse([{ ...QUEUE_ISSUE, body: queueBody(warmState) }]);
    }
    if (url.pathname === '/repos/org/repo/issues/55/comments') {
      return jsonResponse([
        {
          id: 30,
          body: '<!-- OPENAGENT_TASK:{"requestId":"req-claimed"} -->',
          reactions: { total_count: 2, eyes: 1, '+1': 1 }
        },
        {
          id: 31,
          body: '<!-- OPENAGENT_TASK:{"requestId":"req-other"} -->',
          reactions: { total_count: 0 }
        }
      ]);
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
      return jsonResponse({
        content: Buffer.from(JSON.stringify({ id: 'req-done', mode: 'edit', status: 'ok', reply: 'Готово' }), 'utf8').toString('base64'),
        encoding: 'base64'
      });
    }
    return new Response('{}', { status: 404 });
  };

  try {
    for (const requestId of ['req-claimed', 'req-stale']) {
      const res = await statusApi.onRequestGet({
        request: statusRequest(`requestId=${requestId}&mode=edit&runId=705`),
        env: ENV
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.state, 'in_progress');
      assert.notEqual(body.state, 'queued');
      assert.equal(body.replyReady, false);
    }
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

test('cancelling a waiting task never hard-cancels the active warm runner', async () => {
  const busy = { state: 'busy', runId: 777, activeRequestId: 'req-active' };

  const softWaiting = await postCancel(
    { requestId: 'req-waiting', cancelMode: 'soft', runId: 777 },
    { state: busy }
  );
  assert.equal(softWaiting.status, 200);
  assert.equal(softWaiting.body.ok, true);
  assert.equal(softWaiting.body.mode, 'pending');
  assert.equal(softWaiting.body.via, 'comment');
  assert.equal(softWaiting.comments.length, 1);
  assert.match(softWaiting.comments[0], /"requestId":"req-waiting"/);
  assert.deepEqual(softWaiting.cancelledRuns, []);

  const hardWaiting = await postCancel(
    { requestId: 'req-waiting', cancelMode: 'hard', runId: 777 },
    { state: busy }
  );
  assert.equal(hardWaiting.status, 200);
  assert.equal(hardWaiting.body.ok, true);
  assert.equal(hardWaiting.body.mode, 'pending');
  assert.equal(hardWaiting.body.via, 'comment');
  assert.equal(hardWaiting.comments.length, 1);
  assert.match(hardWaiting.comments[0], /"requestId":"req-waiting"/);
  assert.deepEqual(hardWaiting.cancelledRuns, []);

  const hardActive = await postCancel(
    { requestId: 'req-active', cancelMode: 'hard', runId: 777 },
    { state: busy }
  );
  assert.equal(hardActive.status, 200);
  assert.equal(hardActive.body.ok, true);
  assert.equal(hardActive.body.mode, 'hard');
  assert.equal(hardActive.body.via, 'cancel_run');
  assert.deepEqual(hardActive.cancelledRuns, [777]);
  assert.equal(hardActive.comments.length, 0);
});

test('panel pending cancel polling does not escalate to hard run cancellation', () => {
  const source = fs.readFileSync(new URL('../assets/panel.js', import.meta.url), 'utf8');
  const start = source.indexOf('function startCancelPendingPolling');
  const end = source.indexOf('async function cancelActiveTask', start);
  assert.ok(start > 0 && end > start);
  const body = source.slice(start, end);
  const guard = body.indexOf("if (initialMode === 'pending') return;");
  const hard = body.indexOf("sendCancelRequest(task, 'hard')");
  assert.ok(guard > 0 && hard > guard);
  assert.match(source, /if \(cancelMode === 'soft' && task\.state !== 'in_progress'\) cancelMode = 'pending';/);
});
