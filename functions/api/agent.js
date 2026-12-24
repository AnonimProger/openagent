import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  normalizeMode,
  buildPrefix,
  randomRequestId,
  readJsonBody,
  getRunnerState
} from './_shared.js';

function escapeMarkerJson(value) {
  return JSON.stringify(value)
    .replace(/<!--/g, '\\u003C!--')
    .replace(/-->/g, '--\\u003E');
}

async function tryWarmRunner(env, payload) {
  const runner = await getRunnerState(env);
  if (!runner || !runner.issue || !runner.state) return null;
  const state = runner.state;
  if (state.state !== 'warm' || !state.runId || !state.warmUntil) return null;

  const warmUntilMs = Date.parse(state.warmUntil);
  if (!Number.isFinite(warmUntilMs) || warmUntilMs - Date.now() <= 20000) return null;

  try {
    const runRes = await fetch(
      `${repoApi(env)}/actions/runs/${encodeURIComponent(state.runId)}`,
      { headers: githubHeaders(env) }
    );
    if (!runRes.ok) return null;
    const runData = await runRes.json();
    if (!runData || runData.status !== 'in_progress') return null;
  } catch (e) {
    return null;
  }

  try {
    const commentBody = `<!-- OPENAGENT_TASK:${escapeMarkerJson(payload)} -->`;
    const commentRes = await fetch(
      `${repoApi(env)}/issues/${runner.issue.number}/comments`,
      {
        method: 'POST',
        headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ body: commentBody })
      }
    );
    if (!commentRes.ok) return null;
    return { runId: state.runId };
  } catch (e) {
    return null;
  }
}

export async function onRequestPost({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = await readJsonBody(request);
  if (!body) return json({ error: 'Некорректный JSON' }, 400);

  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) {
    return json({ error: 'Пустой запрос' }, 400);
  }

  const selectedMode = normalizeMode(body.mode);
  const rawRequestId = body.requestId != null ? String(body.requestId).trim() : '';
  const selectedRequestId = rawRequestId || randomRequestId();
  const forceNewRun = Boolean(body.forceNewRun);

  const prefix = buildPrefix(selectedMode, selectedRequestId);
  const fullPrompt = `${prefix}\n\nЗапрос пользователя:\n${prompt}`;
  const dispatchedAt = new Date().toISOString();
  const payload = {
    prompt: fullPrompt,
    mode: selectedMode,
    requestId: selectedRequestId,
    dispatchedAt
  };

  if (!forceNewRun) {
    const warm = await tryWarmRunner(env, payload);
    if (warm) {
      return json({
        ok: true,
        status: 'queued',
        queued: true,
        via: 'warm_runner',
        runId: warm.runId,
        mode: selectedMode,
        requestId: selectedRequestId,
        dispatchedAt
      });
    }
  }

  let ghRes;
  try {
    ghRes = await fetch(`${repoApi(env)}/dispatches`, {
      method: 'POST',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        event_type: 'opencode-edit',
        client_payload: payload
      })
    });
  } catch (e) {
    return json({ error: `Не удалось связаться с GitHub API: ${e && e.message ? e.message : 'сетевая ошибка'}` }, 502);
  }

  if (!ghRes.ok) {
    const err = await ghRes.text();
    return json({ error: `GitHub dispatch API ${ghRes.status}: ${String(err).slice(0, 300)}` }, 500);
  }

  return json({
    ok: true,
    status: 'queued',
    queued: true,
    via: 'dispatch',
    runId: null,
    mode: selectedMode,
    requestId: selectedRequestId,
    dispatchedAt
  });
}
