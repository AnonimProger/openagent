import {
  json,
  repoApi,
  githubHeaders,
  requireAuth,
  readJsonBody,
  encodeRepoPath,
  branch,
  snippet
} from './_shared.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_FILE_BYTES / 3) * 4;
const FORBIDDEN_SEGMENTS = new Set([
  '.gitkeep',
  '.ds_store',
  'thumbs.db',
  'desktop.ini',
  '.gitignore',
  '.gitattributes'
]);

function validatePath(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 400) return null;
  if (value.startsWith('/') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.includes('..')) return null;
  if (!value.startsWith('files/')) return null;

  const parts = value.split('/');
  if (parts.length < 2 || parts[0] !== 'files') return null;
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  for (const seg of parts.slice(1)) {
    const lower = seg.toLowerCase();
    if (seg.startsWith('.')) return null;
    if (FORBIDDEN_SEGMENTS.has(lower)) return null;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(seg)) return null;
    if (seg !== seg.trim()) return null;
  }
  return parts.join('/');
}

function cleanBase64(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(/\s+/g, '');
  if (clean.length > MAX_BASE64_LENGTH) return { error: 'too_large' };
  if (clean.length % 4 !== 0) return { error: 'invalid_base64' };
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return { error: 'invalid_base64' };
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const bytes = Math.floor((clean.length * 3) / 4) - padding;
  if (bytes > MAX_FILE_BYTES) return { error: 'too_large' };
  return { clean, bytes };
}

async function fetchExistingFile(env, path) {
  const ref = branch(env);
  return fetch(
    `${repoApi(env)}/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(ref)}`,
    { headers: githubHeaders(env) }
  );
}

export async function onRequestGet({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  try {
    const ref = branch(env);
    const res = await fetch(
      `${repoApi(env)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
      { headers: githubHeaders(env) }
    );
    if (!res.ok) {
      const error = await res.text();
      return json({ error: `GitHub Trees API ${res.status}: ${snippet(error)}` }, 502);
    }
    const data = await res.json();
    const tree = Array.isArray(data.tree) ? data.tree : [];
    const files = tree
      .filter((item) => item && item.type === 'blob' && typeof item.path === 'string')
      .filter((item) => item.path.startsWith('files/'))
      .filter((item) => !item.path.split('/').some((part) => part.startsWith('.')))
      .map((item) => ({
        path: item.path,
        name: item.path.split('/').pop(),
        size: typeof item.size === 'number' ? item.size : null,
        sha: item.sha || null
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'ru'));

    return json({ ok: true, files });
  } catch (err) {
    return json({ error: `Не удалось получить список файлов: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
  }
}

export async function onRequestPut({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = await readJsonBody(request);
  if (!body) return json({ error: 'Некорректный JSON' }, 400);

  const path = validatePath(body.path);
  if (!path) return json({ error: 'Недопустимый путь. Разрешены только пути вида files/...' }, 400);

  const decoded = cleanBase64(body.contentBase64);
  if (!decoded) return json({ error: 'contentBase64 должен быть строкой в base64' }, 400);
  if (decoded.error === 'too_large') return json({ error: 'Файл больше 2 МБ' }, 413);
  if (decoded.error === 'invalid_base64') return json({ error: 'Некорректные данные base64' }, 400);

  const fileName = path.split('/').pop();
  const message = String(body.message || `Upload ${fileName} via OpenAgent`).trim().slice(0, 200) || `Upload ${fileName}`;
  const ref = branch(env);

  try {
    let sha = typeof body.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(body.sha.trim()) ? body.sha.trim() : '';
    if (!sha) {
      const existingRes = await fetchExistingFile(env, path);
      if (existingRes.ok) {
        const existingData = await existingRes.json();
        if (existingData && existingData.sha) sha = existingData.sha;
      } else if (existingRes.status !== 404) {
        const error = await existingRes.text();
        return json({ error: `GitHub contents API ${existingRes.status}: ${snippet(error)}` }, 502);
      }
    }

    const payload = {
      message,
      content: decoded.clean,
      branch: ref
    };
    if (sha) payload.sha = sha;

    const putRes = await fetch(
      `${repoApi(env)}/contents/${encodeRepoPath(path)}`,
      {
        method: 'PUT',
        headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      }
    );
    if (!putRes.ok) {
      const error = await putRes.text();
      const status = putRes.status === 409 ? 409 : putRes.status === 404 ? 404 : 502;
      return json({ error: `GitHub contents API ${putRes.status}: ${snippet(error)}` }, status);
    }
    const data = await putRes.json();
    const commitUrl = (data && data.commit && data.commit.html_url) || null;
    return json({ ok: true, path, commitUrl });
  } catch (err) {
    return json({ error: `Не удалось сохранить файл: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
  }
}

export async function onRequestDelete({ request, env }) {
  const authError = requireAuth(request, env);
  if (authError) return authError;

  const body = await readJsonBody(request);
  if (!body) return json({ error: 'Некорректный JSON' }, 400);

  const path = validatePath(body.path);
  if (!path) return json({ error: 'Недопустимый путь. Разрешены только пути вида files/...' }, 400);

  const fileName = path.split('/').pop();
  const message = String(body.message || `Delete ${fileName} via OpenAgent`).trim().slice(0, 200) || `Delete ${fileName}`;
  const ref = branch(env);

  try {
    let sha = typeof body.sha === 'string' && /^[0-9a-f]{7,40}$/i.test(body.sha.trim()) ? body.sha.trim() : '';
    if (!sha) {
      const existingRes = await fetchExistingFile(env, path);
      if (existingRes.status === 404) {
        return json({ error: 'Файл не найден' }, 404);
      }
      if (!existingRes.ok) {
        const error = await existingRes.text();
        return json({ error: `GitHub contents API ${existingRes.status}: ${snippet(error)}` }, 502);
      }
      const existingData = await existingRes.json();
      if (!existingData || !existingData.sha) {
        return json({ error: 'Не удалось определить sha файла' }, 502);
      }
      sha = existingData.sha;
    }

    const delRes = await fetch(
      `${repoApi(env)}/contents/${encodeRepoPath(path)}`,
      {
        method: 'DELETE',
        headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ message, sha, branch: ref })
      }
    );
    if (!delRes.ok) {
      const error = await delRes.text();
      const status = delRes.status === 409 ? 409 : delRes.status === 404 ? 404 : 502;
      return json({ error: `GitHub contents API ${delRes.status}: ${snippet(error)}` }, status);
    }
    const data = await delRes.json();
    const commitUrl = (data && data.commit && data.commit.html_url) || null;
    return json({ ok: true, path, commitUrl });
  } catch (err) {
    return json({ error: `Не удалось удалить файл: ${err && err.message ? err.message : 'ошибка сети'}` }, 502);
  }
}
