import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  normalizeMode,
  isSelfImproveMode,
  detectSelfImproveIntent,
  buildPrefix,
  randomRequestId,
  readJsonBody,
  getRunnerStateDetailed,
  validateModel,
  validateAgent,
  snippet
} from './_shared.js';

function escapeMarkerJson(value) {
  return JSON.stringify(value)
    .replace(/<!--/g, '\\u003C!--')
    .replace(/-->/g, '--\\u003E');
}

async function tryWarmRunner(env, payload) {
  const runner = await getRunnerStateDetailed(env);
  if (runner.error) {
    return {
      ok: false,
      safeFallback: false,
      reason: `Не удалось проверить очередь тёплого раннера (${runner.error}). Проверьте права GITHUB_PAT «Issues: Read and write» и значения GITHUB_OWNER/GITHUB_REPO. Новый запуск не создан, чтобы не плодить дубли.`
    };
  }
  if (!runner.issue) {
    return { ok: false, safeFallback: true, reason: 'queue_not_initialized' };
  }
  const state = runner.state;
  if (!state) {
    return { ok: false, safeFallback: true, reason: 'queue_state_missing' };
  }
  const stateName = String(state.state || '');
  if (stateName !== 'warm' && stateName !== 'busy') {
    return { ok: false, safeFallback: true, reason: `runner_${stateName || 'idle'}` };
  }
  if (!state.runId || !state.warmUntil) {
    return { ok: false, safeFallback: true, reason: 'state_incomplete' };
  }

  const warmUntilMs = Date.parse(state.warmUntil);
  if (!Number.isFinite(warmUntilMs) || warmUntilMs - Date.now() <= 20000) {
    return { ok: false, safeFallback: true, reason: 'warm_window_expiring' };
  }

  try {
    const runRes = await fetch(
      `${repoApi(env)}/actions/runs/${encodeURIComponent(state.runId)}`,
      { headers: githubHeaders(env) }
    );
    if (!runRes.ok) {
      if (runRes.status === 404) {
        return { ok: false, safeFallback: true, reason: 'run_not_found' };
      }
      let detail = '';
      try { detail = snippet(await runRes.text(), 180); } catch (e) {}
      return {
        ok: false,
        safeFallback: false,
        reason: `Не удалось проверить активный раннер (GitHub Actions API ${runRes.status}). Проверьте право GITHUB_PAT «Actions: Read».${detail ? ` Ответ GitHub: ${detail}` : ''}`
      };
    }
    const runData = await runRes.json();
    if (!runData || runData.status !== 'in_progress') {
      return { ok: false, safeFallback: true, reason: `run_${runData && runData.status ? runData.status : 'unknown'}` };
    }
  } catch (e) {
    return {
      ok: false,
      safeFallback: false,
      reason: `Не удалось проверить активный раннер: ${e && e.message ? e.message : 'сетевая ошибка'}`
    };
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
    if (!commentRes.ok) {
      let detail = '';
      try { detail = snippet(await commentRes.text(), 200); } catch (e) {}
      return {
        ok: false,
        safeFallback: false,
        reason: `Не удалось передать задачу тёплому раннеру (GitHub Issues API ${commentRes.status}). Проверьте право GITHUB_PAT «Issues: Read and write».${detail ? ` Ответ GitHub: ${detail}` : ''}`
      };
    }
    return { ok: true, runId: state.runId };
  } catch (e) {
    return {
      ok: false,
      safeFallback: false,
      reason: `Не удалось передать задачу тёплому раннеру: ${e && e.message ? e.message : 'сетевая ошибка'}`
    };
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

  const modelCheck = validateModel(body.model);
  if (!modelCheck.ok) {
    return json({ error: 'Некорректная модель: допустимы латиница, цифры, . _ : / - (2–120 символов, не с дефиса)' }, 400);
  }
  const agentCheck = validateAgent(body.agent);
  if (!agentCheck.ok) {
    return json({ error: 'Некорректный агент: допустимы латиница, цифры, . _ - (1–64 символа, не с дефиса)' }, 400);
  }

  const baseMode = normalizeMode(body.mode);
  const wantsSelfImproveFlag = body.selfImprove === true || String(body.selfImprove || '').toLowerCase() === 'true';
  // Chat stays read-only for normal questions. A system-change demand explicitly
  // flagged by the UI or formulated as an imperative system change is routed to
  // the autonomous edit pipeline (feature branch -> checks -> review -> merge).
  const requestedSelfImprove = wantsSelfImproveFlag
    || isSelfImproveMode(body.mode)
    || (baseMode === 'chat' && detectSelfImproveIntent(prompt));
  const selectedMode = requestedSelfImprove ? 'edit' : baseMode;
  const rawRequestId = body.requestId != null ? String(body.requestId).trim() : '';
  const selectedRequestId = rawRequestId || randomRequestId();
  const forceNewRun = Boolean(body.forceNewRun);

  const prefix = buildPrefix(requestedSelfImprove ? 'self-improve' : selectedMode, selectedRequestId);
  const fullPrompt = `${prefix}\n\nЗапрос пользователя:\n${prompt}`;
  const dispatchedAt = new Date().toISOString();
  const payload = {
    prompt: fullPrompt,
    mode: selectedMode,
    requestId: selectedRequestId,
    dispatchedAt,
    source: requestedSelfImprove ? 'website-chat-system-change' : 'website-chat'
  };
  if (requestedSelfImprove) payload.selfImprove = true;
  if (modelCheck.value) payload.model = modelCheck.value;
  if (agentCheck.value) payload.agent = agentCheck.value;

  let warmFallbackReason = '';
  if (!forceNewRun) {
    const warm = await tryWarmRunner(env, payload);
    if (warm.ok) {
      return json({
        ok: true,
        status: 'queued',
        queued: true,
        via: 'warm_runner',
        runId: warm.runId,
        mode: selectedMode,
        selfImprove: requestedSelfImprove,
        requestId: selectedRequestId,
        dispatchedAt,
        model: modelCheck.value || null,
        agent: agentCheck.value || null
      });
    }
    if (!warm.safeFallback) {
      return json({
        error: warm.reason || 'Тёплый раннер активен, но не удалось передать ему задачу. Новый запуск не создан.',
        warmFallbackBlocked: true
      }, 502);
    }
    warmFallbackReason = warm.reason || '';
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
    selfImprove: requestedSelfImprove,
    requestId: selectedRequestId,
    dispatchedAt,
    model: modelCheck.value || null,
    agent: agentCheck.value || null,
    warmFallbackReason
  });
}
