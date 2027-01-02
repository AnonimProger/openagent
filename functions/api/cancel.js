import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  readJsonBody,
  getRunnerState,
  getRunnerStateDetailed,
  escapeMarkerJson,
  snippet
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

async function postAbortMarker(env, issueNumber, requestId) {
  const marker = `<!-- OPENAGENT_ABORT:${escapeMarkerJson({
    requestId,
    at: new Date().toISOString()
  })} -->`;
  const res = await fetch(
    `${repoApi(env)}/issues/${issueNumber}/comments`,
    {
      method: 'POST',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ body: marker })
    }
  );
  if (!res.ok) {
    let detail = '';
    try { detail = snippet(await res.text(), 200); } catch (e) {}
    return {
      ok: false,
      error: `Не удалось отправить мягкую отмену (GitHub Issues API ${res.status}). Проверьте право GITHUB_PAT «Issues: Read and write».${detail ? ` Ответ GitHub: ${detail}` : ''}`
    };
  }
  return { ok: true };
}

async function tryHardCancel(env, runId) {
  if (!runId) return { ok: false, error: 'Не указан runId запуска' };
  try {
    const result = await cancelWorkflowRun(env, runId);
    if (!result.ok) {
      return {
        error: `GitHub cancel API ${result.status}: ${String(result.error || '').slice(0, 300)}`
      };
    }
    return {
      ok: true,
      response: {
        ok: true,
        action: 'cancel_message',
        mode: 'hard',
        via: 'cancel_run',
        runId: Number(runId)
      }
    };
  } catch (err) {
    return {
      error: `Не удалось отменить запуск: ${err && err.message ? err.message : 'ошибка сети'}`
    };
  }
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

  if (action === 'cancel_message') {
    const requestId = body.requestId != null ? String(body.requestId).trim() : '';
    if (!requestId) return json({ error: 'Не указан requestId сообщения' }, 400);
    const requestedMode = String(body.cancelMode || body.mode || '').trim().toLowerCase();
    if (requestedMode && !['soft', 'hard', 'pending'].includes(requestedMode)) {
      return json({ error: 'Неизвестный режим отмены. Допустимо: soft, hard, pending' }, 400);
    }

    if (requestedMode === 'hard') {
      let runnerInfo = null;
      if (requestId) {
        try {
          runnerInfo = await getRunnerStateDetailed(env);
        } catch (e) {
          runnerInfo = null;
        }
      }
      const hardIssue = runnerInfo && runnerInfo.issue ? runnerInfo.issue : null;
      const hardState = runnerInfo && runnerInfo.state ? runnerInfo.state : null;
      const hardStateName = String(hardState && hardState.state ? hardState.state : '');
      const hardActiveRequestId = hardState && hardState.activeRequestId != null
        ? String(hardState.activeRequestId).trim()
        : '';
      const hardWarmRunId = hardState && hardState.runId != null ? String(hardState.runId) : '';
      let hardRunId = runId || hardWarmRunId;

      // Принудительная остановка не должна убивать общий тёплый раннер,
      // если отменяется задача, которая ещё ждёт своей очереди.
      if (hardIssue && (hardStateName === 'busy' || hardStateName === 'warm')) {
        const targetsWarmRun = !runId || !hardWarmRunId || String(runId) === hardWarmRunId;
        const isActiveTask = hardStateName === 'busy' && hardActiveRequestId === requestId;
        if (targetsWarmRun && !isActiveTask) {
          const sent = await postAbortMarker(env, hardIssue.number, requestId);
          if (!sent.ok) return json({ error: sent.error }, 502);
          return json({
            ok: true,
            action,
            mode: 'pending',
            via: 'comment',
            requestId,
            runId: hardWarmRunId ? Number(hardWarmRunId) : (runId ? Number(runId) : null)
          });
        }
      }

      if (!hardRunId) return json({ error: 'Не указан runId запуска' }, 400);
      const hard = await tryHardCancel(env, hardRunId);
      if (!hard.ok) return json({ error: hard.error }, 502);
      return json(hard.response);
    }

    let runnerInfo = null;
    try {
      runnerInfo = await getRunnerStateDetailed(env);
    } catch (err) {
      runnerInfo = { issue: null, state: null, error: err && err.message ? err.message : 'сетевая ошибка' };
    }
    if (runnerInfo && runnerInfo.error) {
      return json({
        error: `Не удалось проверить очередь раннера (${runnerInfo.error}). Проверьте право GITHUB_PAT «Issues: Read and write».`
      }, 502);
    }
    const issue = runnerInfo && runnerInfo.issue ? runnerInfo.issue : null;
    const state = runnerInfo && runnerInfo.state ? runnerInfo.state : null;
    const stateName = String(state && state.state ? state.state : '');
    const activeRequestId = state && state.activeRequestId != null ? String(state.activeRequestId) : '';

    if (requestedMode === 'soft' || requestedMode === 'pending') {
      if (!issue) {
        if (runId) {
          const hard = await tryHardCancel(env, runId);
          if (!hard.ok) return json({ error: hard.error }, 502);
          return json(hard.response);
        }
        return json({ error: 'Очередь раннера недоступна. Не удалось отправить мягкую отмену.' }, 502);
      }
      const isActiveTask = stateName === 'busy' && activeRequestId === requestId;
      const effectiveMode = requestedMode === 'pending'
        ? 'pending'
        : (isActiveTask ? 'soft' : 'pending');
      const sent = await postAbortMarker(env, issue.number, requestId);
      if (!sent.ok) return json({ error: sent.error }, 502);
      return json({
        ok: true,
        action,
        mode: effectiveMode,
        via: 'comment',
        requestId,
        runId: state && state.runId != null ? state.runId : (runId ? Number(runId) : null)
      });
    }

    // Автовыбор: если задача уже выполняется в тёплом раннере — мягкая отмена,
    // если только ждёт своей очереди — pending. Маркер привязан к requestId,
    // поэтому активная чужая задача не будет затронута.
    if (issue && (stateName === 'busy' || stateName === 'warm')) {
      const sent = await postAbortMarker(env, issue.number, requestId);
      if (!sent.ok) return json({ error: sent.error }, 502);
      const isActive = stateName === 'busy' && activeRequestId === requestId;
      return json({
        ok: true,
        action,
        mode: isActive ? 'soft' : 'pending',
        via: 'comment',
        requestId,
        runId: state && state.runId != null ? state.runId : (runId ? Number(runId) : null)
      });
    }

    if (runId) {
      const hard = await tryHardCancel(env, runId);
      if (!hard.ok) return json({ error: hard.error }, 502);
      return json(hard.response);
    }

    if (issue) {
      const sent = await postAbortMarker(env, issue.number, requestId);
      if (!sent.ok) return json({ error: sent.error }, 502);
      return json({
        ok: true,
        action,
        mode: 'pending',
        via: 'comment',
        requestId,
        runId: state && state.runId != null ? state.runId : null
      });
    }

    return json({ error: 'Не удалось отменить сообщение: очередь и runId недоступны' }, 502);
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
