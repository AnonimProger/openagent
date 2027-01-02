import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  parseReplyContent,
  normalizeReplyData,
  fetchLastReply,
  getRunnerState,
  MAX_ATTEMPTS
} from './_shared.js';

function readRateLimit(res) {
  try {
    const value = res.headers.get('x-ratelimit-remaining');
    if (value == null || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  } catch (e) {
    return null;
  }
}

function mapState(status, conclusion) {
  const value = String(status || '').toLowerCase();
  if (!value || value === 'queued') return 'queued';
  if (['waiting', 'pending', 'requested'].includes(value)) return 'starting';
  if (value === 'in_progress') return 'in_progress';
  if (value === 'completed') {
    if (conclusion === 'success') return 'completed';
    if (conclusion === 'cancelled') return 'cancelled';
    return 'failed';
  }
  if (value === 'cancelled') return 'cancelled';
  if (['failure', 'failed', 'timed_out'].includes(value)) return 'failed';
  return 'queued';
}

function pipelineFields(data) {
  if (!data || typeof data !== 'object') return {};
  const fields = {};
  if (data.selfImprove) fields.selfImprove = true;
  if (typeof data.branch === 'string' && data.branch.trim()) fields.branch = data.branch.trim();
  if (data.merged != null) fields.merged = Boolean(data.merged);
  const verification = data.verification;
  if (verification && typeof verification === 'object') {
    fields.verification = {
      status: String(verification.status || ''),
      summary: String(verification.summary || ''),
      checks: Array.isArray(verification.checks)
        ? verification.checks.slice(0, 20).map((check) => ({
            name: String(check && check.name || ''),
            ok: Boolean(check && check.ok),
            durationMs: Number(check && check.durationMs) || 0
          }))
        : [],
      reviewer: verification.reviewer && typeof verification.reviewer === 'object'
        ? {
            verdict: String(verification.reviewer.verdict || ''),
            detail: String(verification.reviewer.detail || '').slice(0, 600)
          }
        : null
    };
  }
  return fields;
}

async function fetchLatestCommit(env, since) {
  const headers = githubHeaders(env);
  const listRes = await fetch(`${repoApi(env)}/commits?per_page=1`, { headers });
  if (!listRes.ok) {
    const error = await listRes.text();
    throw new Error(`GitHub commits API ${listRes.status}: ${error}`);
  }

  const list = await listRes.json();
  const first = Array.isArray(list) ? list[0] : null;
  if (!first || !first.sha) return null;

  const detailRes = await fetch(`${repoApi(env)}/commits/${first.sha}`, { headers });
  if (!detailRes.ok) {
    const error = await detailRes.text();
    throw new Error(`GitHub commit API ${detailRes.status}: ${error}`);
  }

  const detail = await detailRes.json();
  const commitDate =
    (detail.commit && detail.commit.committer && detail.commit.committer.date) ||
    (detail.commit && detail.commit.author && detail.commit.author.date) ||
    (first.commit && first.commit.committer && first.commit.committer.date) ||
    (first.commit && first.commit.author && first.commit.author.date) ||
    null;

  if (since && commitDate) {
    const sinceMs = Date.parse(since);
    const commitMs = Date.parse(commitDate);
    if (Number.isFinite(sinceMs) && Number.isFinite(commitMs) && commitMs < sinceMs) {
      return null;
    }
  }

  const message =
    (detail.commit && detail.commit.message) ||
    (first.commit && first.commit.message) ||
    'AI update';
  const files = Array.isArray(detail.files) ? detail.files : [];

  return {
    sha: detail.sha || first.sha,
    message: String(message).trim(),
    date: commitDate,
    files: files.map((file) => file && file.filename).filter(Boolean)
  };
}

async function handleLatest(env) {
  try {
    const content = await fetchLastReply(env);
    const parsed = normalizeReplyData(parseReplyContent(content));
    const latestStatus = parsed && parsed.status === 'cancelled'
      ? 'cancelled'
      : parsed && parsed.status === 'error'
        ? 'failed'
        : 'completed';
    return json({
      status: latestStatus,
      conclusion: parsed ? (latestStatus === 'cancelled' ? 'cancelled' : latestStatus === 'failed' ? 'failure' : 'success') : null,
      replyReady: Boolean(parsed),
      replyData: parsed,
      ...pipelineFields(parsed),
      reply: content,
      content,
      isFallback: false,
      latest: true
    });
  } catch (err) {
    return json({ error: err && err.message ? err.message : 'Не удалось получить last_reply.json' }, 502);
  }
}

async function readWarmSession(env, knownRun) {
  const empty = {
    active: false,
    warmUntil: null,
    runId: null,
    state: '',
    activeRequestId: null,
    syncStatus: null,
    issueNumber: null
  };
  try {
    const runner = await getRunnerState(env);
    const state = runner && runner.state ? runner.state : null;
    if (!state) return empty;
    const issueNumber = runner && runner.issue && Number.isFinite(Number(runner.issue.number))
      ? Number(runner.issue.number)
      : null;
    const warmUntilMs = state.warmUntil ? Date.parse(state.warmUntil) : NaN;
    let active = state.state === 'warm' && Number.isFinite(warmUntilMs) && warmUntilMs > Date.now();
    if (active && state.runId != null) {
      try {
        let runData = knownRun && String(knownRun.id) === String(state.runId) ? knownRun : null;
        if (!runData) {
          const runRes = await fetch(
            `${repoApi(env)}/actions/runs/${encodeURIComponent(state.runId)}`,
            { headers: githubHeaders(env) }
          );
          if (runRes.ok) runData = await runRes.json();
          else active = false;
        }
        if (!runData || runData.status !== 'in_progress') active = false;
      } catch (e) {
        active = false;
      }
    }
    return {
      active,
      warmUntil: state.warmUntil || null,
      runId: state.runId != null ? state.runId : null,
      state: state.state || '',
      activeRequestId: state.activeRequestId != null ? state.activeRequestId : null,
      syncStatus: state.syncStatus && typeof state.syncStatus === 'object' ? state.syncStatus : null,
      issueNumber
    };
  } catch (e) {
    return empty;
  }
}

function hasTerminalReply(parsed) {
  if (!parsed) return false;
  const status = String(parsed.status || '').toLowerCase();
  return status === 'ok' || status === 'error' || status === 'cancelled' || status === '';
}

function reportAttemptCurrent(parsed) {
  const raw = parsed && parsed.attemptsUsed != null ? Number(parsed.attemptsUsed) : NaN;
  if (!Number.isFinite(raw) || raw < 1) return 1;
  return Math.min(Math.floor(raw), MAX_ATTEMPTS);
}

function reportResponseState(parsed, run) {
  const reportStatus = String(parsed && parsed.status || '').toLowerCase();
  const runCancelled = Boolean(run && String(run.conclusion || '').toLowerCase() === 'cancelled');
  const responseState = reportStatus === 'error'
    ? 'failed'
    : (reportStatus === 'cancelled' || runCancelled)
      ? 'cancelled'
      : 'completed';
  const runConcluded = run && run.conclusion;
  return {
    state: responseState,
    status: responseState === 'completed'
      ? 'completed'
      : responseState === 'cancelled'
        ? 'cancelled'
        : (run && run.status ? run.status : 'failed'),
    conclusion: responseState === 'failed'
      ? (runConcluded || 'failure')
      : responseState === 'cancelled'
        ? 'cancelled'
        : (runConcluded && runConcluded !== 'cancelled' ? runConcluded : 'success')
  };
}

function pendingTaskMarker(body, requestId) {
  const match = String(body || '').match(/<!--\s*OPENAGENT_TASK:([\s\S]*?)-->/);
  if (!match) return false;
  try {
    const parsed = JSON.parse(match[1]);
    if (!parsed || typeof parsed !== 'object') return false;
    return String(parsed.requestId || '') === String(requestId);
  } catch (e) {
    return false;
  }
}

async function hasPendingWarmTask(env, issueNumber, requestId) {
  if (!issueNumber || !requestId) return false;
  try {
    const res = await fetch(
      `${repoApi(env)}/issues/${encodeURIComponent(issueNumber)}/comments?per_page=100&sort=created&direction=desc`,
      { headers: githubHeaders(env) }
    );
    if (!res.ok) return false;
    const data = await res.json();
    const comments = Array.isArray(data) ? data : [];
    for (const comment of comments) {
      if (!comment || !pendingTaskMarker(comment.body, requestId)) continue;
      // Раннер ставит reactions при взятии задачи (eyes) и завершении (+1/-1).
      // Комментарий без реакций — задача ещё действительно ждёт очереди.
      const reactions = comment.reactions && typeof comment.reactions === 'object'
        ? comment.reactions
        : null;
      const total = reactions ? Number(reactions.total_count) : 0;
      if (reactions && Number.isFinite(total) && total > 0) continue;
      return true;
    }
  } catch (e) {}
  return false;
}

async function isQueuedBehindWarmRunner(env, run, warmSession, requestId) {
  if (!run || !warmSession || !requestId) return false;
  // Очередь существует только внутри живого запуска тёплого раннера:
  // завершённый запуск или истёкшее окно раннера уже не должны держать
  // задачу в статусе queued.
  if (String(run.status || '') !== 'in_progress') return false;
  const warmState = String(warmSession.state || '');
  if (warmState !== 'busy' && warmState !== 'warm') return false;
  const warmUntilMs = warmSession.warmUntil ? Date.parse(warmSession.warmUntil) : NaN;
  if (!Number.isFinite(warmUntilMs) || warmUntilMs <= Date.now()) return false;
  if (warmSession.runId == null || run.id == null) return false;
  if (String(warmSession.runId) !== String(run.id)) return false;
  const activeRequestId = warmSession.activeRequestId != null
    ? String(warmSession.activeRequestId).trim()
    : '';
  if (warmState === 'busy') {
    if (!activeRequestId || activeRequestId === requestId) return false;
  } else if (activeRequestId && activeRequestId === requestId) {
    return false;
  }
  // queued показываем только задаче, которая действительно лежит в очереди
  // комментариев тёплого раннера и ещё не взята в работу.
  return hasPendingWarmTask(env, warmSession.issueNumber, requestId);
}

function extractSteps(job) {
  const steps = Array.isArray(job && job.steps) ? job.steps : [];
  return steps.map((step) => ({
    number: step.number != null ? step.number : 0,
    name: step.name || '',
    status: step.status || '',
    conclusion: step.conclusion || null
  }));
}

async function handleStatus({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const url = new URL(request.url);

  if (url.searchParams.get('latest') === '1' || url.searchParams.get('latest') === 'true') {
    return handleLatest(env);
  }

  const sinceParam = url.searchParams.get('since');
  const requestId = String(url.searchParams.get('requestId') || '').trim();
  const requestedMode = url.searchParams.get('mode') === 'chat' ? 'chat' : 'edit';
  const runIdParam = String(url.searchParams.get('runId') || '').trim();
  const runIdRequested = /^\d+$/.test(runIdParam);

  let rateLimitRemaining = null;
  let run = null;
  let runFetchError = null;

  if (runIdParam && /^\d+$/.test(runIdParam)) {
    try {
      const runRes = await fetch(`${repoApi(env)}/actions/runs/${runIdParam}`, {
        headers: githubHeaders(env)
      });
      const rl = readRateLimit(runRes);
      if (rl != null) rateLimitRemaining = rl;
      if (runRes.ok) {
        run = await runRes.json();
      } else if (runRes.status !== 404) {
        const error = await runRes.text();
        runFetchError = `GitHub Actions API ${runRes.status}: ${error}`;
      }
    } catch (err) {
      runFetchError = err && err.message ? err.message : 'Ошибка сети GitHub API';
    }
  }

  if (!run && !runFetchError && !runIdRequested) {
    try {
      const runsRes = await fetch(`${repoApi(env)}/actions/runs?per_page=1`, {
        headers: githubHeaders(env)
      });
      const rl = readRateLimit(runsRes);
      if (rl != null) rateLimitRemaining = rl;
      if (!runsRes.ok) {
        const error = await runsRes.text();
        runFetchError = `GitHub Actions API ${runsRes.status}: ${error}`;
      } else {
        const runsData = await runsRes.json();
        const runs = Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs : [];
        run = runs[0] || null;
      }
    } catch (err) {
      runFetchError = err && err.message ? err.message : 'Ошибка сети GitHub API';
    }
  }

  if (runFetchError) {
    return json({ error: runFetchError, serverTime: new Date().toISOString() }, 502);
  }

  const warmSession = await readWarmSession(env, run);
  const serverTime = new Date().toISOString();

  // Готовый отчёт важнее очереди: тёплый раннер может оставаться живым и
  // обслуживать следующие задачи, пока в last_reply.json уже лежит результат
  // завершённой/отменённой/упавшей задачи. Не маскируем его статусом queued.
  let replySnapshot = null;
  if (requestId) {
    try {
      const content = await fetchLastReply(env);
      const parsed = normalizeReplyData(parseReplyContent(content));
      replySnapshot = { content, parsed, error: null };
    } catch (err) {
      replySnapshot = { content: null, parsed: null, error: err };
    }
    if (replySnapshot.parsed && replySnapshot.parsed.id === requestId && hasTerminalReply(replySnapshot.parsed)) {
      const parsed = replySnapshot.parsed;
      const content = replySnapshot.content;
      const reportState = reportResponseState(parsed, run);
      const createdAt = run ? (run.created_at || null) : null;
      const startedAt = run ? (run.run_started_at || run.started_at || run.created_at || null) : null;
      const updatedAt = run ? (run.updated_at || null) : null;
      const durationMs =
        startedAt && updatedAt
          ? Math.max(0, Date.parse(updatedAt) - Date.parse(startedAt))
          : null;
      return json({
        serverTime: new Date().toISOString(),
        status: reportState.status,
        state: reportState.state,
        conclusion: reportState.conclusion,
        runId: run ? (run.id || null) : null,
        runUrl: run ? (run.html_url || null) : null,
        startedAt,
        updatedAt,
        durationMs,
        timing: {
          createdAt,
          runStartedAt: startedAt,
          updatedAt,
          durationSec: durationMs != null ? Math.round(durationMs / 1000) : null
        },
        requestId: requestId || null,
        mode: requestedMode,
        model: parsed.model != null ? String(parsed.model) : null,
        agent: parsed.agent != null ? String(parsed.agent) : null,
        attempt: { current: reportAttemptCurrent(parsed), max: MAX_ATTEMPTS, jobName: '' },
        currentStep: null,
        steps: [],
        warmSession,
        syncStatus: warmSession.syncStatus || null,
        rateLimitRemaining,
        replyReady: true,
        replyData: parsed,
        reply: content,
        content,
        ...pipelineFields(parsed),
        isFallback: false
      });
    }
  }

  // Задача, переданная в занятый тёплый раннер, ждёт в очереди того же
  // запуска: не показываем ей шаги и попытки активной чужой задачи.
  if (await isQueuedBehindWarmRunner(env, run, warmSession, requestId)) {
    return json({
      serverTime,
      status: 'queued',
      state: 'queued',
      conclusion: null,
      runId: run.id || null,
      runUrl: run.html_url || null,
      startedAt: null,
      updatedAt: null,
      durationMs: null,
      timing: { createdAt: run.created_at || null, runStartedAt: null, updatedAt: null, durationSec: null },
      requestId: requestId || null,
      mode: requestedMode,
      attempt: { current: 1, max: MAX_ATTEMPTS, jobName: '' },
      currentStep: null,
      steps: [],
      warmSession,
      syncStatus: warmSession.syncStatus || null,
      rateLimitRemaining,
      replyReady: false,
      replyData: null,
      reply: null,
      content: null,
      isFallback: false
    });
  }

  if (!run) {
    return json({
      serverTime,
      status: 'queued',
      state: 'queued',
      conclusion: null,
      runId: null,
      runUrl: null,
      startedAt: null,
      updatedAt: null,
      durationMs: null,
      timing: { createdAt: null, runStartedAt: null, updatedAt: null, durationSec: null },
      requestId: requestId || null,
      mode: requestedMode,
      attempt: { current: 1, max: MAX_ATTEMPTS, jobName: '' },
      currentStep: null,
      steps: [],
      warmSession: {
        active: warmSession.active,
        warmUntil: warmSession.warmUntil,
        runId: warmSession.runId,
        state: warmSession.state || '',
        activeRequestId: warmSession.activeRequestId || null
      },
      syncStatus: warmSession.syncStatus || null,
      rateLimitRemaining,
      replyReady: false,
      replyData: null,
      reply: null,
      content: null,
      isFallback: false
    });
  }

  let state = mapState(run.status, run.conclusion);
  let status = run.status || 'queued';
  let staleRun = false;

  // Не отдаём результат предыдущего запуска, если новый ещё не появился в GitHub.
  // Для явно переданного runId (например, тёплый раннер) эту проверку не применяем.
  if (!runIdRequested && sinceParam && run.created_at) {
    const since = Date.parse(sinceParam);
    const created = Date.parse(run.created_at);
    if (Number.isFinite(since) && Number.isFinite(created) && created + 5000 < since) {
      state = 'queued';
      status = 'queued';
      staleRun = true;
    }
  }

  if (staleRun) {
    return json({
      serverTime: new Date().toISOString(),
      status: 'queued',
      state: 'queued',
      conclusion: null,
      runId: null,
      runUrl: null,
      startedAt: null,
      updatedAt: null,
      durationMs: null,
      timing: { createdAt: null, runStartedAt: null, updatedAt: null, durationSec: null },
      requestId: requestId || null,
      mode: requestedMode,
      attempt: { current: 1, max: MAX_ATTEMPTS, jobName: '' },
      currentStep: null,
      steps: [],
      warmSession,
      syncStatus: warmSession.syncStatus || null,
      rateLimitRemaining,
      replyReady: false,
      replyData: null,
      reply: null,
      content: null,
      isFallback: false
    });
  }

  const createdAt = run.created_at || null;
  const startedAt = run.run_started_at || run.started_at || run.created_at || null;
  const updatedAt = run.updated_at || null;
  const durationMs =
    startedAt && updatedAt
      ? Math.max(0, Date.parse(updatedAt) - Date.parse(startedAt))
      : null;
  const durationSec = durationMs != null ? Math.round(durationMs / 1000) : null;

  let attemptCurrent = 1;
  let jobName = '';
  let currentStep = null;
  let steps = [];

  if (run.id) {
    try {
      const jobsRes = await fetch(`${repoApi(env)}/actions/runs/${run.id}/jobs?per_page=100`, {
        headers: githubHeaders(env)
      });
      const rl = readRateLimit(jobsRes);
      if (rl != null) rateLimitRemaining = rl;
      if (jobsRes.ok) {
        const jobsData = await jobsRes.json();
        const jobs = Array.isArray(jobsData.jobs) ? jobsData.jobs : [];
        const attemptJobs = jobs
          .map((job) => {
            const match = /attempt[_-]?(\d+)/i.exec(String(job.name || ''));
            return { job, num: match ? Number(match[1]) : 0 };
          })
          .filter((item) => item.num > 0);

        const activeStatuses = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];
        let selected = attemptJobs.find((item) => activeStatuses.includes(item.job.status));
        if (!selected && attemptJobs.length) {
          selected = attemptJobs.slice().sort((a, b) => {
            const aTime = Date.parse(a.job.completed_at || a.job.started_at || 0) || 0;
            const bTime = Date.parse(b.job.completed_at || b.job.started_at || 0) || 0;
            if (aTime !== bTime) return bTime - aTime;
            return b.num - a.num;
          })[0];
        }

        if (selected) {
          attemptCurrent = selected.num;
          jobName = selected.job.name || '';
          steps = extractSteps(selected.job);
          const inProgress = steps.find((step) => step.status === 'in_progress');
          const lastCompleted = steps.filter((step) => step.status === 'completed').slice(-1)[0];
          const activeStep = inProgress || lastCompleted || null;
          if (activeStep) {
            currentStep = {
              number: activeStep.number,
              total: steps.length,
              name: activeStep.name
            };
          }
        }
      }
    } catch (e) {
      // Оставляем значения по умолчанию.
    }
  }

  const base = {
    serverTime: new Date().toISOString(),
    status,
    state,
    conclusion: ['completed', 'failed', 'cancelled'].includes(state) ? (run.conclusion || (state === 'failed' ? 'failure' : null)) : null,
    runId: run.id || null,
    runUrl: run.html_url || null,
    startedAt,
    updatedAt,
    durationMs,
    timing: {
      createdAt,
      runStartedAt: startedAt,
      updatedAt,
      durationSec
    },
    requestId: requestId || null,
    mode: requestedMode,
    model: null,
    agent: null,
    attempt: {
      current: attemptCurrent,
      max: MAX_ATTEMPTS,
      jobName
    },
    currentStep,
    steps,
    warmSession,
    syncStatus: warmSession.syncStatus || null,
    rateLimitRemaining,
    replyReady: false,
    replyData: null,
    reply: null,
    content: null,
    isFallback: false
  };

  const shouldFetchReply =
    Boolean(requestId) || ['completed', 'failed', 'cancelled'].includes(state);
  if (!shouldFetchReply) {
    return json(base);
  }

  let content = null;
  let parsed = null;
  let fetchError = null;
  if (replySnapshot) {
    content = replySnapshot.content;
    parsed = replySnapshot.parsed;
    fetchError = replySnapshot.error;
  } else {
    try {
      content = await fetchLastReply(env);
      parsed = normalizeReplyData(parseReplyContent(content));
    } catch (err) {
      fetchError = err;
    }
  }

  const matchesRequest = requestId
    ? Boolean(parsed && parsed.id && parsed.id === requestId)
    : Boolean(parsed && state === 'completed');

  if (parsed && matchesRequest) {
    const reportState = reportResponseState(
      parsed,
      state === 'cancelled' && String(parsed.status || '').toLowerCase() !== 'error'
        ? { ...run, conclusion: 'cancelled' }
        : run
    );
    return json({
      ...base,
      serverTime: new Date().toISOString(),
      state: reportState.state,
      status: reportState.status,
      conclusion: reportState.conclusion,
      model: parsed.model != null ? String(parsed.model) : null,
      agent: parsed.agent != null ? String(parsed.agent) : null,
      reply: content,
      content,
      replyData: parsed,
      ...pipelineFields(parsed),
      replyReady: true,
      isFallback: false
    });
  }

  if (state === 'completed' && run.conclusion === 'success' && requestId) {
    try {
      const since = sinceParam || run.created_at || run.started_at || null;
      const commit = await fetchLatestCommit(env, since);
      if (commit) {
        const fallbackReplyData = {
          status: 'ok',
          id: requestId,
          mode: requestedMode,
          reply: commit.message,
          changed_files: commit.files,
          sha: commit.sha,
          isFallback: true
        };
        return json({
          ...base,
          reply: content,
          content,
          replyData: fallbackReplyData,
          replyReady: true,
          isFallback: true
        });
      }
    } catch (e) {
      // Возвращаем базовый ответ без запасного отчёта.
    }
  }

  if (fetchError && ['completed', 'failed', 'cancelled'].includes(state)) {
    return json({
      ...base,
      error: fetchError && fetchError.message ? fetchError.message : 'Не удалось получить last_reply.json'
    }, 502);
  }

  return json({
    ...base,
    reply: content,
    content,
    replyData: parsed,
    replyReady: Boolean(parsed && matchesRequest),
    isFallback: false
  });
}

export async function onRequestGet(context) {
  return handleStatus(context);
}

export async function onRequestPost(context) {
  return handleStatus(context);
}
