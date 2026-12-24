import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  readJsonBody,
  getRunnerState
} from './_shared.js';

async function cancelWorkflowRun(env, runId) {
  const res = await fetch(
    `${repoApi(env)}/actions/runs/${encodeURIComponent(runId)}/cancel`,
    {
      method: 'POST',
      headers: githubHeaders(env)
    }
  );
  if (!res.ok && res.status !== 202) {
    const error = await res.text();
    return { ok: false, status: res.status, error };
  }
  return { ok: true };
}

export async function onRequestPost({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = await readJsonBody(request);
  if (!body) return json({ error: 'Некорректный JSON' }, 400);

  const action = String(body.action || '').trim();
  const runIdRaw = body.runId != null ? String(body.runId).trim() : '';
  const runId = /^\d+$/.test(runIdRaw) ? runIdRaw : '';

  if (action === 'cancel_run') {
    if (!runId) return json({ error: 'Не указан runId запуска' }, 400);
    try {
      const result = await cancelWorkflowRun(env, runId);
      if (!result.ok) {
        return json({
          error: `GitHub cancel API ${result.status}: ${String(result.error || '').slice(0, 300)}`
        }, 502);
      }
      return json({ ok: true, action, runId: Number(runId) });
    } catch (err) {
      return json({ error: `Не удалось отменить запуск: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
    }
  }

  if (action === 'sleep_runner') {
    let commentSent = false;
    let via = 'none';
    let issueRunId = null;

    try {
      const runner = await getRunnerState(env);
      if (runner && runner.issue) {
        issueRunId = runner.state && runner.state.runId != null ? runner.state.runId : null;
        const commentRes = await fetch(
          `${repoApi(env)}/issues/${runner.issue.number}/comments`,
          {
            method: 'POST',
            headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ body: '<!-- OPENAGENT_SLEEP -->' })
          }
        );
        if (commentRes.ok) {
          commentSent = true;
          via = 'comment';
        }
      }
    } catch (e) {
      commentSent = false;
    }

    if (commentSent) {
      return json({ ok: true, action, via, runId: issueRunId });
    }

    if (runId) {
      try {
        const result = await cancelWorkflowRun(env, runId);
        if (!result.ok) {
          return json({
            error: `GitHub cancel API ${result.status}: ${String(result.error || '').slice(0, 300)}`
          }, 502);
        }
        return json({ ok: true, action, via: 'cancel_run', runId: Number(runId) });
      } catch (err) {
        return json({ error: `Не удалось остановить раннер: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
      }
    }

    return json({ error: 'Очередь недоступна, и runId не передан' }, 502);
  }

  return json({ error: 'Неизвестное действие' }, 400);
}
