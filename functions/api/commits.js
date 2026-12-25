import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  readJsonBody,
  buildPrefix,
  randomRequestId,
  branch,
  snippet
} from './_shared.js';

function mapCommit(item) {
  if (!item) return null;
  const sha = String(item.sha || '');
  const commit = item.commit || {};
  const message = String(commit.message || '').trim();
  const author =
    (commit.author && commit.author.name) ||
    (commit.committer && commit.committer.name) ||
    (item.author && item.author.login) ||
    'unknown';
  const date =
    (commit.author && commit.author.date) ||
    (commit.committer && commit.committer.date) ||
    null;
  return {
    sha,
    shortSha: sha.slice(0, 7),
    message,
    author,
    date,
    url: item.html_url || ''
  };
}

async function handleList(env, shaParam) {
  const headers = githubHeaders(env);
  const ref = branch(env);

  if (shaParam) {
    if (!/^[0-9a-f]{7,40}$/i.test(shaParam)) {
      return json({ error: 'Некорректный sha коммита' }, 400);
    }
    const res = await fetch(`${repoApi(env)}/commits/${shaParam}`, { headers });
    if (res.status === 404) return json({ error: 'Коммит не найден' }, 404);
    if (!res.ok) {
      const error = await res.text();
      return json({ error: `GitHub commit API ${res.status}: ${snippet(error)}` }, 502);
    }
    const data = await res.json();
    const meta = mapCommit(data);
    const files = (Array.isArray(data.files) ? data.files : []).map((file) => ({
      filename: file.filename || '',
      status: file.status || 'modified',
      additions: typeof file.additions === 'number' ? file.additions : 0,
      deletions: typeof file.deletions === 'number' ? file.deletions : 0,
      patch: typeof file.patch === 'string' ? file.patch.slice(0, 40000) : ''
    }));
    return json({
      ok: true,
      ...meta,
      files
    });
  }

  const res = await fetch(
    `${repoApi(env)}/commits?per_page=12&sha=${encodeURIComponent(ref)}`,
    { headers }
  );
  if (!res.ok) {
    const error = await res.text();
    return json({ error: `GitHub commits API ${res.status}: ${snippet(error)}` }, 502);
  }
  const data = await res.json();
  const list = (Array.isArray(data) ? data : []).map(mapCommit).filter(Boolean);
  return json({ ok: true, commits: list });
}

export async function onRequestGet({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  try {
    const url = new URL(request.url);
    const shaParam = String(url.searchParams.get('sha') || '').trim();
    return await handleList(env, shaParam);
  } catch (err) {
    return json({ error: `Не удалось получить коммиты: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
  }
}

export async function onRequestPost({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = await readJsonBody(request);
  if (!body) return json({ error: 'Некорректный JSON' }, 400);

  if (String(body.action || '').trim() !== 'revert') {
    return json({ error: 'Неизвестное действие' }, 400);
  }

  const sha = String(body.sha || '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
    return json({ error: 'Некорректный sha коммита' }, 400);
  }

  const requestId = randomRequestId();
  const dispatchedAt = new Date().toISOString();
  const prefix = buildPrefix('edit', requestId);
  const prompt = [
    prefix,
    '',
    `ЗАДАЧА: Безопасно откатить изменения коммита ${sha}.`,
    `Сначала изучи коммит ${sha} (git show --stat ${sha} и diff), затем отмени его изменения, не переписывая историю: используй git revert --no-commit ${sha} (или аккуратно восстанови затронутые файлы к состоянию до этого коммита) и разреши конфликты. Коммит, проверки и merge в main выполнит раннер.`,
    'Если коммит уже отменён, пуст или отсутствует — не ломай репозиторий, просто объясни это в отчёте.',
    'Разрешено изменять любые файлы проекта, включая functions/, .github/workflows/*, scripts/agent-runner.mjs, opencode.json, opencode_catalog.json и index.html: откат выполняется в отдельной ветке и попадёт в main только после зелёных проверок и независимого ревью.',
    `После завершения обязательно запиши отчёт в last_reply.json в корне репозитория с "id": "${requestId}" и "mode": "edit".`
  ].join('\n');

  const payload = {
    prompt,
    mode: 'edit',
    requestId,
    source: 'website-commits-revert',
    dispatchedAt
  };

  try {
    const ghRes = await fetch(`${repoApi(env)}/dispatches`, {
      method: 'POST',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        event_type: 'opencode-edit',
        client_payload: payload
      })
    });
    if (!ghRes.ok) {
      const error = await ghRes.text();
      return json({ error: `GitHub dispatch API ${ghRes.status}: ${snippet(error)}` }, 502);
    }
    return json({
      ok: true,
      queued: true,
      status: 'queued',
      via: 'dispatch',
      runId: null,
      requestId,
      mode: 'edit',
      dispatchedAt,
      sha
    });
  } catch (err) {
    return json({ error: `Не удалось поставить откат в очередь: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
  }
}
