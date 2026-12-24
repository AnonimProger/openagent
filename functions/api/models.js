import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  readJsonBody,
  getRunnerStateDetailed,
  fetchCatalog,
  escapeMarkerJson,
  randomRequestId,
  snippet
} from './_shared.js';

async function readSyncStatus(env) {
  try {
    const runner = await getRunnerStateDetailed(env);
    if (runner && runner.state && runner.state.syncStatus && typeof runner.state.syncStatus === 'object') {
      return runner.state.syncStatus;
    }
  } catch (e) {}
  return null;
}

export async function onRequestGet({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  try {
    const catalog = await fetchCatalog(env);
    const syncStatus = await readSyncStatus(env);
    if (!catalog) {
      return json({ ok: true, catalog: null, models: [], agents: [], syncStatus });
    }
    return json({
      ok: true,
      ...catalog,
      catalog,
      syncStatus
    });
  } catch (err) {
    return json({ error: err && err.message ? err.message : 'Не удалось прочитать каталог моделей' }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = (await readJsonBody(request)) || {};
  const forceUpgrade = Boolean(body.forceUpgrade);
  const syncId = body.syncId != null && String(body.syncId).trim()
    ? String(body.syncId).trim()
    : randomRequestId();
  const dispatchedAt = new Date().toISOString();
  const syncPayload = {
    mode: 'sync_models',
    requestId: syncId,
    syncId,
    forceUpgrade,
    dispatchedAt
  };

  const runner = await getRunnerStateDetailed(env);
  if (runner.error) {
    return json({
      error: `Не удалось проверить очередь раннера (${runner.error}). Проверьте права GITHUB_PAT «Issues: Read and write» и «Actions: Read».`
    }, 502);
  }

  const state = runner.state;
  const stateName = String(state && state.state ? state.state : '');
  if (stateName === 'busy') {
    return json({
      error: 'Раннер занят выполнением задачи. Дождитесь завершения и повторите синхронизацию каталога.'
    }, 409);
  }

  if (runner.issue && state && stateName === 'warm' && state.runId && state.warmUntil) {
    const warmUntilMs = Date.parse(state.warmUntil);
    const notExpiring = Number.isFinite(warmUntilMs) && warmUntilMs - Date.now() > 20000;
    if (notExpiring) {
      let runActive = false;
      try {
        const runRes = await fetch(
          `${repoApi(env)}/actions/runs/${encodeURIComponent(state.runId)}`,
          { headers: githubHeaders(env) }
        );
        if (!runRes.ok) {
          if (runRes.status === 404) {
            runActive = false;
          } else {
            let detail = '';
            try { detail = snippet(await runRes.text(), 180); } catch (e) {}
            return json({
              error: `Не удалось проверить активный раннер (GitHub Actions API ${runRes.status}). Проверьте право GITHUB_PAT «Actions: Read».${detail ? ` Ответ GitHub: ${detail}` : ''}`
            }, 502);
          }
        } else {
          const runData = await runRes.json();
          runActive = Boolean(runData && runData.status === 'in_progress');
        }
      } catch (err) {
        return json({
          error: `Не удалось проверить активный раннер: ${err && err.message ? err.message : 'сетевая ошибка'}`
        }, 502);
      }

      if (runActive) {
        try {
          const commentBody = `<!-- OPENAGENT_SYNC_MODELS:${escapeMarkerJson(syncPayload)} -->`;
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
            return json({
              error: `Не удалось передать синхронизацию тёплому раннеру (GitHub Issues API ${commentRes.status}). Проверьте право GITHUB_PAT «Issues: Read and write».${detail ? ` Ответ GitHub: ${detail}` : ''}`
            }, 502);
          }
          return json({
            ok: true,
            status: 'queued',
            queued: true,
            via: 'warm_runner',
            mode: 'sync_models',
            syncId,
            requestId: syncId,
            runId: state.runId,
            forceUpgrade,
            dispatchedAt
          });
        } catch (err) {
          return json({
            error: `Не удалось передать синхронизацию тёплому раннеру: ${err && err.message ? err.message : 'сетевая ошибка'}`
          }, 502);
        }
      }
    }
  }

  let ghRes;
  try {
    ghRes = await fetch(`${repoApi(env)}/dispatches`, {
      method: 'POST',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        event_type: 'opencode-edit',
        client_payload: syncPayload
      })
    });
  } catch (err) {
    return json({ error: `Не удалось связаться с GitHub API: ${err && err.message ? err.message : 'сетевая ошибка'}` }, 502);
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
    mode: 'sync_models',
    syncId,
    requestId: syncId,
    runId: null,
    forceUpgrade,
    dispatchedAt
  });
}
