export const MAX_ATTEMPTS = 3;
export const QUEUE_TITLE = '[OpenAgent Runtime Queue]';
export const QUEUE_LABEL = 'openagent-queue';

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

export function githubHeaders(env, extra = {}) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${env.GITHUB_PAT}`,
    'User-Agent': 'Cloudflare-Pages-Agent',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra
  };
}

export function owner(env) {
  return env.GITHUB_OWNER;
}

export function repo(env) {
  return env.GITHUB_REPO;
}

export function branch(env) {
  return env.GITHUB_BRANCH || 'main';
}

export function repoApi(env) {
  return `https://api.github.com/repos/${owner(env)}/${repo(env)}`;
}

export function timingSafeEqual(a, b) {
  const left = String(a == null ? '' : a);
  const right = String(b == null ? '' : b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

export function requireAuth(request, env) {
  const auth = request.headers.get('Authorization');
  const expected = env.ADMIN_SECRET ? `Bearer ${env.ADMIN_SECRET}` : '';
  if (!expected || !timingSafeEqual(auth || '', expected)) {
    return json({ error: 'Неверный пароль' }, 401);
  }
  return null;
}

export const MODEL_RE = /^[A-Za-z0-9._:/-]+$/;
export const AGENT_RE = /^[A-Za-z0-9._-]+$/;

export function validateModel(value) {
  if (value == null || String(value).trim() === '') return { ok: true, value: '' };
  const entered = String(value).trim();
  if (entered.length < 2 || entered.length > 120 || entered.startsWith('-') || !MODEL_RE.test(entered)) {
    return { ok: false, value: entered };
  }
  return { ok: true, value: entered };
}

export function validateAgent(value) {
  if (value == null || String(value).trim() === '') return { ok: true, value: '' };
  const entered = String(value).trim();
  if (entered.length < 1 || entered.length > 64 || entered.startsWith('-') || !AGENT_RE.test(entered)) {
    return { ok: false, value: entered };
  }
  return { ok: true, value: entered };
}

export function escapeMarkerJson(value) {
  return JSON.stringify(value)
    .replace(/<!--/g, '\\u003C!--')
    .replace(/-->/g, '--\\u003E');
}

export async function fetchCatalog(env) {
  const ref = branch(env);
  const res = await fetch(
    `${repoApi(env)}/contents/opencode_catalog.json?ref=${encodeURIComponent(ref)}`,
    { headers: githubHeaders(env) }
  );
  if (res.status === 404) return null;
  if (!res.ok) {
    const error = await res.text();
    throw new Error(`GitHub contents API ${res.status}: ${error}`);
  }
  const data = await res.json();
  let text = '';
  if (data && typeof data.content === 'string') {
    text = data.encoding === 'base64' ? decodeBase64(data.content) : data.content;
  }
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

export function normalizeMode(mode) {
  const value = String(mode || '').trim().toLowerCase();
  if (['chat', 'readonly', 'read-only', 'question', 'questions', 'вопросы', 'чат'].includes(value)) {
    return 'chat';
  }
  return 'edit';
}

export function isSelfImproveMode(mode) {
  const value = String(mode || '').trim().toLowerCase();
  return [
    'self-improve',
    'self_improve',
    'selfimprove',
    'selfimprovement',
    'system-change',
    'system_change',
    'самоулучшение',
    'изменить-систему'
  ].includes(value);
}

const SELF_IMPROVE_VERB = '(?:измени|измените|изменить|поменяй|поменяйте|поменять|доработай|доработайте|доработать|улучши|улучшите|улучшить|исправь|исправьте|исправить|почини|почините|починить|добавь|добавьте|добавить|удали|удалите|удалить|обнови|обновите|обновить|реализуй|реализуйте|реализовать|внедри|внедрите|внедрить|переделай|переделайте|переделать|настрой|настройте|настроить|разреши|разрешите|разрешить)';
const SELF_IMPROVE_TARGET = '(?:систем|проект|сайт|агент|раннер|openagent|функци|панел|чат|workflow|скрипт|api|код|интерфейс|страниц|стил|дизайн)';
const SELF_IMPROVE_INTENT_RE = new RegExp(
  `(?:^|[.!?,;:\\n]\\s*)(?:(?:пожалуйста|можешь|можете|нужно|надо|прошу|сделай|сделайте|давай)\\s+)*${SELF_IMPROVE_VERB}\\s+[^.!?\\n]{0,100}${SELF_IMPROVE_TARGET}`,
  'i'
);

export function detectSelfImproveIntent(text) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) return false;
  if (/\/self[-_ ]?improve\b/i.test(value)) return true;
  if (/самоулучшен/i.test(value)) return true;
  if (/(?:измени|доработай|улучши)\s+(?:самого\s+себя|себя|систему)/i.test(value)) return true;
  return SELF_IMPROVE_INTENT_RE.test(value);
}

export function buildPrefix(mode, requestId) {
  const id = requestId ? String(requestId).trim() : '';
  const idNote = id ? `Обязательно укажи "id": "${id}" в файле last_reply.json.` : '';
  const selfImprove = isSelfImproveMode(mode);

  if (normalizeMode(mode) === 'chat') {
    return [
      'РЕЖИМ РАБОТЫ: ЧАТ (ТОЛЬКО ВОПРОСЫ).',
      'Ты только отвечаешь на вопросы пользователя. Запрещено изменять код проекта, конфигурацию, файлы в папке files/ и любые другие файлы репозитория.',
      'Единственное разрешённое действие — записать свой ответ пользователю в файл last_reply.json в корне репозитория.',
      `Формат last_reply.json: {"id": "${id || '<requestId>'}", "mode": "chat", "status": "ok", "reply": "текст ответа пользователю"}.`,
      idNote,
      'Не вноси никаких правок в проект.'
    ].filter(Boolean).join('\n');
  }

  const lines = [
    'РЕЖИМ РАБОТЫ: РЕДАКТИРОВАНИЕ.',
    'Ты можешь изменять код и файлы проекта для выполнения задачи пользователя.',
    'После завершения работы обязательно запиши в файл last_reply.json в корне репозитория понятный отчёт на русском языке о том, что сделано.',
    `Формат last_reply.json: {"id": "${id || '<requestId>'}", "mode": "edit", "status": "ok", "reply": "краткий отчёт по пунктам", "changed_files": ["изменённый файл"], "note": "что проверить вручную (необязательно)"}.`,
    idNote,
    'В поле reply кратко перечисли конкретные изменения: что добавлено, исправлено или удалено.',
    'Не выполняй git commit, git push, git merge и не переключай ветки — изменения закоммитит, проверит и смержит раннер.'
  ];
  if (selfImprove) {
    lines.push(
      'РЕЖИМ РАБОТЫ: АВТОНОМНОЕ УЛУЧШЕНИЕ СИСТЕМЫ (self-improve).',
      'Разрешено изменять и удалять любые файлы проекта, включая functions/, .github/workflows/*, scripts/agent-runner.mjs, opencode.json, opencode_catalog.json и index.html. Реализуй запрошенное системное изменение полностью, обнови или добавь тесты и документацию.',
      'Раннер создаст отдельную ветку, выполнит детерминированные проверки и независимое read-only ревью и смержит изменения в main только если всё зелёное; красные изменения в main не попадут. Не раскрывай секреты и не добавляй обязательных внешних сервисов, KV или D1.'
    );
  }
  return lines.filter(Boolean).join('\n');
}

export function randomRequestId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch (e) {}
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function readJsonBody(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? data : null;
  } catch (e) {
    return null;
  }
}

export function encodeRepoPath(path) {
  return String(path || '').split('/').map((part) => encodeURIComponent(part)).join('/');
}

export function decodeBase64(content) {
  const binary = atob(String(content || '').replace(/\s/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function parseReplyContent(content) {
  if (content == null) return null;
  if (typeof content === 'object') return content;
  const trimmed = String(content).trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    if (typeof parsed === 'string') return { reply: parsed };
  } catch (e) {}
  return { reply: trimmed };
}

export function normalizeReplyData(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
  if (!reply) return null;
  const idValue = parsed.id != null ? parsed.id : parsed.requestId != null ? parsed.requestId : parsed.request_id;
  let changedFiles = [];
  const filesValue = parsed.changed_files != null ? parsed.changed_files : parsed.changedFiles;
  if (Array.isArray(filesValue)) {
    changedFiles = filesValue
      .map((item) => (typeof item === 'string' ? item : item && (item.filename || item.path || item.name)))
      .filter(Boolean)
      .map(String);
  }
  return {
    ...parsed,
    id: idValue != null ? String(idValue).trim() : '',
    reply,
    changed_files: changedFiles
  };
}

export async function fetchLastReply(env) {
  const ref = branch(env);
  const res = await fetch(
    `${repoApi(env)}/contents/last_reply.json?ref=${encodeURIComponent(ref)}`,
    { headers: githubHeaders(env) }
  );

  if (res.status === 404) return null;
  if (!res.ok) {
    const error = await res.text();
    throw new Error(`GitHub contents API ${res.status}: ${error}`);
  }

  const data = await res.json();
  if (data && typeof data.content === 'string') {
    if (data.encoding === 'base64') return decodeBase64(data.content);
    return data.content;
  }
  return null;
}

export function parseQueueState(body) {
  const match = String(body || '').match(/<!--\s*OPENAGENT_STATE:([\s\S]*?)-->/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

export async function getQueueIssueInfo(env) {
  try {
    const res = await fetch(
      `${repoApi(env)}/issues?state=open&labels=${encodeURIComponent(QUEUE_LABEL)}&per_page=50`,
      { headers: githubHeaders(env) }
    );
    if (!res.ok) {
      let detail = '';
      try { detail = snippet(await res.text(), 180); } catch (e) {}
      return {
        issue: null,
        error: `GitHub Issues API ${res.status}${detail ? `: ${detail}` : ''}`
      };
    }
    const data = await res.json();
    const list = Array.isArray(data) ? data : [];
    const issue = list.find((item) => item && !item.pull_request && String(item.title || '').trim() === QUEUE_TITLE)
      || list.find((item) => item && !item.pull_request && String(item.title || '').includes('OpenAgent Runtime Queue'))
      || null;
    return { issue, error: null };
  } catch (e) {
    return {
      issue: null,
      error: `GitHub Issues API: ${e && e.message ? e.message : 'сетевая ошибка'}`
    };
  }
}

export async function getQueueIssue(env) {
  const info = await getQueueIssueInfo(env);
  return info.issue || null;
}

export async function getRunnerStateDetailed(env) {
  const info = await getQueueIssueInfo(env);
  if (info.error) return { issue: null, state: null, error: info.error };
  if (!info.issue) return { issue: null, state: null, error: null };
  return { issue: info.issue, state: parseQueueState(info.issue.body), error: null };
}

export async function getRunnerState(env) {
  const info = await getRunnerStateDetailed(env);
  if (!info.issue) return null;
  return { issue: info.issue, state: info.state };
}

export function snippet(text, max = 400) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
