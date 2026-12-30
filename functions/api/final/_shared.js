import {
  json,
  githubHeaders,
  repoApi,
  branch,
  owner,
  repo,
  encodeRepoPath,
  decodeBase64,
  timingSafeEqual,
  snippet
} from '../_shared.js';

export const SESSION_COOKIE = 'final_session';
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
export const MEDIA_RELEASE_TAG = 'final-media-vault';
export const MEDIA_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MEDIA_MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MEDIA_ALLOWED_IMAGE = new Set(['image/jpeg', 'image/png', 'image/webp']);
export const MEDIA_ALLOWED_VIDEO = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
export const MEDIA_ORPHAN_DAYS = 14;

export { json, githubHeaders, repoApi, branch, owner, repo, encodeRepoPath, decodeBase64, timingSafeEqual, snippet };

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(value) {
  const binary = atob(String(value || '').replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64UrlEncode(text) {
  return bytesToBase64(new TextEncoder().encode(String(text)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function base64UrlEncodeBytes(bytes) {
  return bytesToBase64(bytes)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(secret || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(String(message || '')));
  return Array.from(new Uint8Array(signature))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export function parseCookies(header) {
  const result = {};
  const raw = String(header || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(value);
    } catch (e) {
      // A malformed percent escape must never crash auth; keep the raw value
      // so signature verification rejects it instead of throwing.
      result[key] = value;
    }
  }
  return result;
}

export function sessionSecret(env) {
  return String((env && env.ADMIN_SECRET) || '');
}

export async function createSessionToken(env, nowSeconds = Math.floor(Date.now() / 1000)) {
  const exp = nowSeconds + SESSION_TTL_SECONDS;
  const secret = sessionSecret(env);
  if (!secret) throw new Error('ADMIN_SECRET is not configured');
  const signature = await hmacHex(secret, `final-session:v1:${exp}`);
  return { token: `${exp}.${signature}`, expiresAt: exp, maxAge: SESSION_TTL_SECONDS };
}

export async function verifySessionToken(token, env, nowSeconds = Math.floor(Date.now() / 1000)) {
  const raw = String(token || '');
  const dot = raw.indexOf('.');
  if (dot <= 0) return { ok: false };
  const expText = raw.slice(0, dot);
  const provided = raw.slice(dot + 1);
  if (!/^\d{6,12}$/.test(expText)) return { ok: false };
  const exp = Number(expText);
  if (!Number.isFinite(exp) || exp <= nowSeconds) return { ok: false };
  const secret = sessionSecret(env);
  if (!secret) return { ok: false };
  const expected = await hmacHex(secret, `final-session:v1:${exp}`);
  if (!timingSafeEqual(provided, expected)) return { ok: false };
  return { ok: true, expiresAt: exp };
}

export function getSessionCookie(request, env) {
  const cookies = parseCookies(request.headers.get('Cookie') || '');
  return cookies[SESSION_COOKIE] || '';
}

export function sessionCookieHeader(token, maxAge = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${Math.max(0, Number(maxAge) || 0)}`;
}

export async function getSession(request, env) {
  const token = getSessionCookie(request, env);
  if (!token) return { authenticated: false };
  const verified = await verifySessionToken(token, env);
  return verified.ok ? { authenticated: true, expiresAt: verified.expiresAt } : { authenticated: false };
}

export async function requireSession(request, env) {
  const session = await getSession(request, env);
  if (!session.authenticated) {
    return json({ error: 'Unauthorized' }, 401);
  }
  return null;
}

export async function readBody(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch (e) {
    return null;
  }
}

function ensureSkipCi(message) {
  const value = String(message || 'chore(final): panel update').trim().slice(0, 180) || 'chore(final): panel update';
  return /\[skip ci\]/i.test(value) ? value : `${value} [skip ci]`;
}

export async function getRepoFile(env, path) {
  const ref = branch(env);
  const res = await fetch(
    `${repoApi(env)}/contents/${encodeRepoPath(path)}?ref=${encodeURIComponent(ref)}`,
    { headers: githubHeaders(env) }
  );
  if (res.status === 404) {
    return { exists: false, sha: null, text: '', data: null };
  }
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`GitHub contents API ${res.status}: ${snippet(detail, 260)}`);
  }
  const payload = await res.json();
  let text = '';
  if (payload && typeof payload.content === 'string') {
    text = payload.encoding === 'base64' ? decodeBase64(payload.content) : payload.content;
  }
  return { exists: true, sha: payload && payload.sha ? payload.sha : null, text, data: payload };
}

export async function getRepoJson(env, path, fallback = null) {
  const file = await getRepoFile(env, path);
  if (!file.exists) return fallback;
  try {
    const parsed = JSON.parse(file.text);
    return parsed == null ? fallback : parsed;
  } catch (e) {
    return fallback;
  }
}

export async function putRepoFile(env, path, content, message, options = {}) {
  const ref = branch(env);
  const maxRetries = Math.max(1, Number(options.maxRetries) || 4);
  let sha = options.sha || null;
  let lastError = '';
  const encoded = bytesToBase64(new TextEncoder().encode(String(content)));
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    if (!sha && attempt > 0) {
      try {
        const current = await getRepoFile(env, path);
        if (current.sha) sha = current.sha;
      } catch (e) {}
    }
    const payload = { message: ensureSkipCi(message), content: encoded, branch: ref };
    if (sha) payload.sha = sha;
    const res = await fetch(`${repoApi(env)}/contents/${encodeRepoPath(path)}`, {
      method: 'PUT',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    if (res.ok) return res.json();
    const detail = await res.text();
    lastError = `GitHub contents API ${res.status}: ${snippet(detail, 260)}`;
    if (res.status === 409 || res.status === 422) {
      sha = null;
      continue;
    }
    throw new Error(lastError);
  }
  throw new Error(lastError || 'GitHub contents API: conflict');
}

export async function putRepoJson(env, path, value, message, options = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (!options.sha) {
    try {
      const current = await getRepoFile(env, path);
      if (current.exists && current.sha) options = { ...options, sha: current.sha };
    } catch (e) {}
  }
  return putRepoFile(env, path, text, message, options);
}

export async function dispatchWorkflow(env, workflowFile, inputs = {}) {
  const cleanInputs = {};
  for (const [key, value] of Object.entries(inputs || {})) {
    if (value === undefined || value === null) continue;
    cleanInputs[key] = typeof value === 'string' ? value : String(value);
  }
  const res = await fetch(
    `${repoApi(env)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`,
    {
      method: 'POST',
      headers: githubHeaders(env, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ref: branch(env), inputs: cleanInputs })
    }
  );
  if (res.status !== 204 && !res.ok) {
    const detail = await res.text();
    throw new Error(`GitHub Actions dispatch API ${res.status}: ${snippet(detail, 260)}`);
  }
  return true;
}

export function randomId(prefix = 'req') {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
      return `${prefix}-${crypto.randomUUID()}`;
    }
  } catch (e) {}
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function isoNow(now = new Date()) {
  return new Date(now).toISOString();
}

export function makeItemId(prefix = 'manual') {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = Math.random().toString(16).slice(2, 6).padEnd(4, '0');
  return `${prefix}-${stamp}-${rand}`;
}

export function stripHtml(value) {
  return String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function plainTextToTelegramHtml(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!raw) return '';
  const escaped = raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .join('\n\n');
}

export function rubricLabelFromConfig(config, rubric) {
  const rubrics = Array.isArray(config && config.rubrics) ? config.rubrics : [];
  for (const entry of rubrics) {
    if (entry && entry.id === rubric) return String(entry.label || rubric);
  }
  const extra = config && config.contentPlan && Array.isArray(config.contentPlan.extraRubrics)
    ? config.contentPlan.extraRubrics
    : [];
  for (const entry of extra) {
    if (entry && entry.id === rubric) return String(entry.label || rubric);
  }
  return { poll_interactive: 'ОПРОС', weekly_digest: 'ДАЙДЖЕСТ' }[rubric] || rubric;
}

export function guessVisualFormat(post) {
  const fmt = String((post && post.visual_format) || '').trim();
  if (fmt) return fmt;
  const rubric = String((post && post.rubric) || '');
  if (rubric === 'poll_interactive' || (post && post.poll)) return 'poll';
  if (rubric === 'light_irony' || rubric === 'weekly_digest') return 'plain_text';
  return 'kpi_card';
}

export function normalizePost(post, item) {
  const result = { ...(post && typeof post === 'object' ? post : {}) };
  result.should_post = true;
  if (!result.post_html) result.post_html = '';
  if (!Array.isArray(result.source_urls)) result.source_urls = [];
  const cover = result.cover && typeof result.cover === 'object' ? { ...result.cover } : {};
  if (!cover.headline) cover.headline = (item && item.headline) || 'FinAl';
  result.cover = cover;
  result.visual_format = guessVisualFormat(result);
  if (!result.topic_fingerprint) result.topic_fingerprint = cover.headline || (item && item.headline) || 'FinAl';
  return result;
}

export const STATUS_LABELS = {
  proposal: 'Предложение ИИ',
  proposed: 'Предложение ИИ',
  draft: 'Черновик',
  queued: 'В очереди',
  publishing: 'Публикуется',
  published: 'Опубликован',
  skipped: 'Отклонён',
  failed: 'Ошибка'
};

export function normalizeStatus(status) {
  const value = String(status || '').trim();
  if (value === 'proposed') return 'proposal';
  if (value === 'moderation' || value === 'moderation_pending' || value === 'submitted') return 'draft';
  if (value === 'published_test') return 'published';
  if (value === 'cancelled') return 'skipped';
  if (!value) return 'proposal';
  return value;
}

export function normalizeItem(item) {
  const copy = { ...(item && typeof item === 'object' ? item : {}) };
  if (!copy.id) copy.id = makeItemId('item');
  copy.status = normalizeStatus(copy.status);
  if (!copy.origin) copy.origin = 'ai';
  if (!copy.createdAt) copy.createdAt = isoNow();
  if (!copy.updatedAt) copy.updatedAt = copy.createdAt;
  if (!Array.isArray(copy.history)) copy.history = [];
  const media = copy.media && typeof copy.media === 'object' ? { ...copy.media } : {};
  if (media.asset_id && !media.url) media.url = `/api/final/media?asset_id=${encodeURIComponent(media.asset_id)}`;
  if (media.asset_id && !media.preview) media.preview = media.url;
  copy.media = media;
  const post = copy.post && typeof copy.post === 'object' ? { ...copy.post } : {};
  post.should_post = post.should_post !== false;
  if (!post.post_html) post.post_html = copy.text || '';
  if (!Array.isArray(post.source_urls)) post.source_urls = [];
  if (!post.cover || typeof post.cover !== 'object') {
    post.cover = { headline: copy.headline || post.topic_fingerprint || 'FinAl' };
  } else if (!post.cover.headline) {
    post.cover = { ...post.cover, headline: copy.headline || post.topic_fingerprint || 'FinAl' };
  }
  copy.post = post;
  if (!copy.headline) {
    copy.headline = String(post.cover.headline || post.topic_fingerprint || 'FinAl');
  }
  if (!copy.text) copy.text = stripHtml(post.post_html);
  if (!copy.textPreview) copy.textPreview = copy.text.slice(0, 400);
  if (!copy.statusReason) copy.statusReason = copy.rationale || '';
  if (!copy.decision_reason) copy.decision_reason = copy.statusReason || copy.rationale || '';
  return copy;
}

export function recordHistory(item, status, reason, at = isoNow()) {
  if (!Array.isArray(item.history)) item.history = [];
  item.history.push({ at, status, reason: reason || '' });
  item.history = item.history.slice(-50);
}

export function parseIsoSafe(value) {
  if (!value) return null;
  const dt = new Date(value);
  return Number.isFinite(dt.getTime()) ? dt : null;
}

const EXTENSION_MIME_MAP = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm'
};

const MIME_ALIASES = {
  'image/jpg': 'image/jpeg'
};

/**
 * Accept a media upload only when its declared MIME type is in the allowed
 * image/video whitelist. Extension inference is used only when the MIME type
 * is missing or generic (application/octet-stream); a mismatched type such as
 * text/html named "photo.png" is rejected instead of being stored and later
 * served inline from the app origin.
 */
export function mediaLimitsForMime(mime, filename = '') {
  let type = String(mime || '').toLowerCase().split(';')[0].trim();
  if (MIME_ALIASES[type]) type = MIME_ALIASES[type];
  if (!type || type === 'application/octet-stream') {
    const name = String(filename || '').toLowerCase();
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1) : '';
    type = EXTENSION_MIME_MAP[ext] || '';
  }
  if (MEDIA_ALLOWED_IMAGE.has(type)) {
    return { kind: 'image', maxBytes: MEDIA_MAX_IMAGE_BYTES, mime: type };
  }
  if (MEDIA_ALLOWED_VIDEO.has(type)) {
    return { kind: 'video', maxBytes: MEDIA_MAX_VIDEO_BYTES, mime: type };
  }
  return null;
}

export const PANEL_STORE_PATH = 'fintech_bot/panel_store.json';
export const STATE_JSON_PATH = 'fintech_bot/state.json';
export const CONFIG_JSON_PATH = 'fintech_bot/config.json';
export const PANEL_RUNS_PATH = 'fintech_bot/panel_runs.json';

export const STATUS_LABELS_RU = {
  proposal: 'Предложение ИИ',
  draft: 'Черновик',
  queued: 'В очереди',
  publishing: 'Публикуется',
  published: 'Опубликован',
  skipped: 'Отклонён',
  failed: 'Ошибка'
};

export const RELEVANCE_LABELS = {
  actual: 'Актуально',
  aging: 'Скоро устареет',
  stale: 'Устарело'
};

export function canonicalStatus(status) {
  const value = normalizeStatus(status);
  return STATUS_LABELS_RU[value] ? value : value || 'proposal';
}

export function deriveSlotKind(item) {
  const post = item && item.post && typeof item.post === 'object' ? item.post : {};
  const rubric = String(post.rubric || item.rubric || '');
  if (rubric === 'poll_interactive' || post.visual_format === 'poll') return 'poll';
  if (rubric === 'weekly_digest') return 'digest';
  if (item && item.origin === 'manual') return 'manual';
  return 'main';
}

export function parseValidityHours(item) {
  const post = item && item.post && typeof item.post === 'object' ? item.post : {};
  const raw = post.visual_format || item.visualFormat || '';
  if (raw === 'poll' || post.rubric === 'poll_interactive') return 48;
  return 24;
}

export function relevanceFor(item, now = new Date(), publishedFingerprints = new Set()) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();
  const status = canonicalStatus(item && item.status);
  const post = item && item.post && typeof item.post === 'object' ? item.post : {};
  const fingerprint = String(
    post.topic_fingerprint || item.topic_fingerprint || (item.headline || '')
  ).trim().toLowerCase();
  const reasonClosed = String((item && (item.decision_reason || item.statusReason)) || '');
  if (status === 'published') {
    return { level: 'actual', label: RELEVANCE_LABELS.actual, relevant: true, expired: false, reason: 'Пост уже опубликован' };
  }
  if (status === 'skipped' || status === 'failed') {
    return { level: 'stale', label: RELEVANCE_LABELS.stale, relevant: false, expired: true, reason: reasonClosed || 'Пост закрыт и не будет опубликован' };
  }
  if (fingerprint && publishedFingerprints.has(fingerprint)) {
    return { level: 'stale', label: RELEVANCE_LABELS.stale, relevant: false, expired: true, reason: 'Тема уже публиковалась в канале — нужен новый повод' };
  }
  const created = parseIsoSafe(item && item.createdAt);
  let deadline = null;
  const expires = parseIsoSafe(item && (item.expiresAt || item.scheduledFor));
  if (expires) deadline = expires.getTime();
  const ageHours = created ? Math.max(0, (nowMs - created.getTime()) / 3600000) : 0;
  if (ageHours < 18) {
    return {
      level: 'actual',
      label: RELEVANCE_LABELS.actual,
      relevant: true,
      expired: false,
      ageHours: Math.round(ageHours * 10) / 10,
      expiresAt: deadline != null ? new Date(deadline).toISOString() : undefined,
      reason: 'Свежая тема: меньше 18 часов с момента подготовки'
    };
  }
  if (ageHours <= 48) {
    return {
      level: 'aging',
      label: RELEVANCE_LABELS.aging,
      relevant: true,
      expired: false,
      ageHours: Math.round(ageHours * 10) / 10,
      expiresAt: deadline != null ? new Date(deadline).toISOString() : undefined,
      reason: 'Теме 18–48 часов: публиковать можно, но лучше не тянуть'
    };
  }
  return {
    level: 'stale',
    label: RELEVANCE_LABELS.stale,
    relevant: false,
    expired: true,
    ageHours: Math.round(ageHours * 10) / 10,
    expiresAt: deadline != null ? new Date(deadline).toISOString() : undefined,
    reason: 'Теме больше 48 часов — для канала это уже не новость'
  };
}

function normalizeSignalBreakdown(item) {
  const post = item && item.post && typeof item.post === 'object' ? item.post : {};
  const raw = item && (item.signal_breakdown || item.signalBreakdown);
  const source = raw && typeof raw === 'object' ? raw : post.signal_breakdown;
  if (!source || typeof source !== 'object') return null;
  return source;
}

function normalizeVerifierReport(item) {
  const post = item && item.post && typeof item.post === 'object' ? item.post : {};
  const raw = item && (item.verifier_report || item.verifierReport);
  if (raw && typeof raw === 'object') return raw;
  if (post.verifier_report && typeof post.verifier_report === 'object') return post.verifier_report;
  if (item && (item.verifier_passed != null || post.verifier_passed != null)) {
    const errors = Array.isArray(item.verifier_errors)
      ? item.verifier_errors
      : Array.isArray(post.verifier_errors) ? post.verifier_errors : [];
    return {
      passed: item.verifier_passed != null ? Boolean(item.verifier_passed) : Boolean(post.verifier_passed),
      errors,
      nli: item.nli || post.nli || null
    };
  }
  return null;
}

export function enrichItem(item, options = {}) {
  const now = options.now || new Date();
  const published = options.publishedFingerprints || new Set();
  const copy = normalizeItem(item);
  copy.status = canonicalStatus(copy.status);
  copy.statusLabel = STATUS_LABELS_RU[copy.status] || copy.status;
  copy.relevance = relevanceFor(copy, now, published);
  copy.decision_reason = String(copy.decision_reason || copy.statusReason || copy.rationale || '');
  copy.signal_breakdown = normalizeSignalBreakdown(copy);
  copy.verifier_report = normalizeVerifierReport(copy);
  copy.media = copy.media && typeof copy.media === 'object' ? { ...copy.media } : {};
  if (copy.media.asset_id) {
    if (!copy.media.url) copy.media.url = `/api/final/media?asset_id=${encodeURIComponent(copy.media.asset_id)}`;
    if (!copy.media.preview) copy.media.preview = copy.media.url;
  }
  return copy;
}

const MSK_OFFSET_MINUTES = 180;

const SCHEDULE_WEEK = {
  1: [
    { msk: '08:45', kind: 'main', rubric: 'market_fintech', label: 'mon_morning' },
    { msk: '19:00', kind: 'main', rubric: 'deep_signal', label: 'mon_evening' }
  ],
  2: [
    { msk: '08:45', kind: 'main', rubric: 'it_hype', label: 'tue_morning' },
    { msk: '13:00', kind: 'main', rubric: 'market_fintech', label: 'tue_midday' }
  ],
  3: [
    { msk: '08:45', kind: 'main', rubric: 'market_fintech', label: 'wed_morning' },
    { msk: '13:00', kind: 'main', rubric: 'deep_signal', label: 'wed_midday' },
    { msk: '19:00', kind: 'poll', rubric: 'poll_interactive', label: 'wed_poll' }
  ],
  4: [
    { msk: '08:45', kind: 'main', rubric: 'it_hype', label: 'thu_morning' },
    { msk: '13:00', kind: 'main', rubric: 'deep_signal', label: 'thu_midday' }
  ],
  5: [
    { msk: '08:45', kind: 'main', rubric: 'market_fintech', label: 'fri_morning' },
    { msk: '19:00', kind: 'main', rubric: 'it_hype', label: 'fri_evening' }
  ],
  6: [
    { msk: '12:00', kind: 'poll', rubric: 'poll_interactive', label: 'sat_poll' }
  ],
  0: [
    { msk: '19:00', kind: 'digest', rubric: 'weekly_digest', label: 'sun_digest' }
  ]
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function makeSlotKey(scheduledIso, label) {
  const datePart = String(scheduledIso || '').slice(0, 10);
  return datePart ? `${datePart}:${label}` : String(label || 'slot');
}

export function formatMskLabel(slot) {
  const dt = new Date(slot.scheduled_utc);
  const msk = new Date(dt.getTime() + MSK_OFFSET_MINUTES * 60000);
  return `${msk.getUTCFullYear()}-${pad2(msk.getUTCMonth() + 1)}-${pad2(msk.getUTCDate())} ${slot.msk} МСК`;
}

export function buildSchedule(now = new Date(), state = {}, store = {}, daysBack = 1, daysForward = 10) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const slotsState = state && state.slots && typeof state.slots === 'object' ? state.slots : {};
  const items = (store && Array.isArray(store.items)) ? store.items : [];
  const queuedBySlot = {};
  for (const item of items) {
    if (!item || item.status !== 'queued' || !item.slotKey) continue;
    queuedBySlot[item.slotKey] = item;
  }
  const publishedSlotKeys = new Set();
  for (const post of (state && state.publishedPosts) || []) {
    if (post && post.slotKey) publishedSlotKeys.add(post.slotKey);
  }
  const weekday = (day) => new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 12).getUTCDay();
  // Compute MSK calendar day from UTC timestamp.
  const nowMsk = new Date(nowMs + MSK_OFFSET_MINUTES * 60000);
  const base = Date.UTC(nowMsk.getUTCFullYear(), nowMsk.getUTCMonth(), nowMsk.getUTCDate());
  const out = [];
  for (let offset = -daysBack; offset <= daysForward; offset += 1) {
    const dayMs = base + offset * 86400000;
    const day = new Date(dayMs);
    // UTC noon date trick above can shift weekday; use day-of-week from date parts.
    const weekdayMsk = new Date(dayMs + 12 * 3600000).getUTCDay();
    const entries = SCHEDULE_WEEK[weekdayMsk] || [];
    for (const entry of entries) {
      const [hh, mm] = entry.msk.split(':').map(Number);
      const scheduledMs = dayMs + hh * 3600000 + mm * 60000 - MSK_OFFSET_MINUTES * 60000;
      const scheduledIso = new Date(scheduledMs).toISOString();
      const datePart = new Date(scheduledMs + MSK_OFFSET_MINUTES * 60000).toISOString().slice(0, 10);
      const slotKey = `${datePart}:${entry.label}`;
      const deltaMinutes = Math.round(((nowMs - scheduledMs) / 60000) * 100) / 100;
      const stateEntry = slotsState[slotKey] && typeof slotsState[slotKey] === 'object' ? slotsState[slotKey] : null;
      const queuedItem = queuedBySlot[slotKey] || null;
      let status = 'upcoming';
      let statusLabel = 'Запланирован';
      let reason = '';
      if (stateEntry) {
        status = canonicalStatus(stateEntry.status);
        statusLabel = STATUS_LABELS_RU[status] || stateEntry.status || 'Обработан';
        reason = stateEntry.reason || '';
      } else if (queuedItem) {
        status = 'queued';
        statusLabel = 'В очереди';
        reason = `Слот занят постом из очереди «${queuedItem.headline || queuedItem.id}»`;
      } else if (publishedSlotKeys.has(slotKey)) {
        status = 'published';
        statusLabel = 'Опубликован';
        reason = 'Слот уже опубликован';
      } else if (deltaMinutes > 360) {
        status = 'missed';
        statusLabel = 'Пропущен';
        reason = 'Окно публикации истекло — слот не был обработан';
      } else if (deltaMinutes >= -20) {
        status = 'due';
        statusLabel = 'Ожидает публикации';
        reason = 'Слот активен, ждёт ближайший запуск планировщика';
      }
      out.push({
        slot_key: slotKey,
        slotKey,
        label: entry.label,
        msk: entry.msk,
        kind: entry.kind,
        rubric: entry.rubric,
        scheduled_msk: scheduledIso.replace('Z', '+00:00'),
        scheduled_utc: scheduledIso,
        scheduled_msk_label: formatMskLabel({ scheduled_utc: scheduledIso, msk: entry.msk }),
        scheduledFor: scheduledIso,
        scheduledLabel: formatMskLabel({ scheduled_utc: scheduledIso, msk: entry.msk }),
        delta_minutes: deltaMinutes,
        deltaMinutes,
        slotKey,
        status,
        statusLabel,
        reason,
        itemId: queuedItem ? queuedItem.id : (stateEntry && stateEntry.postId) || null
      });
    }
  }
  out.sort((a, b) => String(a.scheduled_utc).localeCompare(String(b.scheduled_utc)));
  return out;
}

export function publishedFingerprintSet(state) {
  const set = new Set();
  for (const post of (state && state.publishedPosts) || []) {
    if (!post || typeof post !== 'object') continue;
    const fp = String(post.topic_fingerprint || post.headline || '').trim().toLowerCase();
    if (fp) set.add(fp);
  }
  return set;
}

export function summarizeStore(store, state, config, now = new Date()) {
  const items = [];
  const published = publishedFingerprintSet(state);
  for (const raw of (store && store.items) || []) {
    if (!raw || typeof raw !== 'object') continue;
    items.push(enrichItem(raw, { now, publishedFingerprints: published }));
  }
  // Published history from state.json provides entries not stored in panel_store.
  const existingIds = new Set(items.map((it) => it.id));
  const existingSlots = new Set(items.map((it) => it.slotKey).filter(Boolean));
  for (const post of (state && state.publishedPosts) || []) {
    if (!post || typeof post !== 'object') continue;
    const pid = post.id || `state-${post.slotKey || post.date || post.publishedAt}`;
    if (existingIds.has(pid) || (post.slotKey && existingSlots.has(post.slotKey))) continue;
    const synth = normalizeItem({
      id: pid,
      status: 'published',
      origin: post.origin || 'auto',
      createdAt: post.publishedAt || post.date || new Date(now).toISOString(),
      updatedAt: post.publishedAt || post.date || new Date(now).toISOString(),
      publishedAt: post.publishedAt || post.date || null,
      slotKey: post.slotKey || null,
      slotLabel: post.slotLabel || post.slotKey || null,
      headline: post.headline || post.topic_fingerprint || 'FinAl',
      statusReason: post.reason || 'Опубликовано автоматически',
      decision_reason: post.reason || 'Опубликовано автоматически',
      rubric: post.rubric || null,
      visualFormat: post.visualFormat || null,
      signalScore: post.signalScore != null ? post.signalScore : null,
      signal_breakdown: post.signal_breakdown || null,
      verifier_report: post.verifier_report || null,
      post: {
        should_post: true,
        rubric: post.rubric || null,
        topic_fingerprint: post.topic_fingerprint || null,
        post_html: post.preview ? `<p>${post.preview}</p>` : '',
        source_urls: post.urls || [],
        cover: { headline: post.headline || 'FinAl' },
        visual_format: post.visualFormat || 'plain_text',
        signal_score: post.signalScore != null ? post.signalScore : null
      },
      sourceUrls: post.urls || [],
      media: {}
    });
    items.push(enrichItem(synth, { now, publishedFingerprints: published }));
  }
  items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  const counts = {};
  for (const item of items) counts[item.status] = (counts[item.status] || 0) + 1;
  const settings = {
    autopostEnabled: true,
    autoPublishMinutes: Number((config && config.moderation && config.moderation.autoPublishMinutes) || 90),
    autoCancelMinutes: Number((config && config.moderation && config.moderation.autoCancelMinutes) || 120),
    highlightThreshold: Number((config && config.signals && config.signals.flagshipScore) || 70),
    ...(store && store.settings && typeof store.settings === 'object' ? store.settings : {})
  };
  if (config && config.autopostEnabled === false) settings.autopostEnabled = false;
  const schedule = buildSchedule(now, state, store);
  const nextSlot = schedule.find((slot) => slot.status === 'due' || slot.status === 'upcoming') || null;
  const history = [];
  for (const item of items) {
    for (const event of item.history || []) {
      history.push({
        id: `${item.id}-${event.at || ''}-${history.length}`,
        itemId: item.id,
        headline: item.headline,
        at: event.at,
        status: canonicalStatus(event.status),
        statusLabel: STATUS_LABELS_RU[canonicalStatus(event.status)] || event.status,
        reason: event.reason || ''
      });
    }
  }
  history.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const queue = items
    .filter((item) => ['queued', 'draft', 'proposal'].includes(item.status))
    .sort((a, b) => {
      const ao = a.order != null ? Number(a.order) : 0;
      const bo = b.order != null ? Number(b.order) : 0;
      if (ao !== bo) return ao - bo;
      return String(a.scheduledFor || a.createdAt || '').localeCompare(String(b.scheduledFor || b.createdAt || ''));
    });
  return {
    ok: true,
    generatedAt: new Date(now).toISOString(),
    channel: {
      name: (config && config.brandName) || 'FinAl',
      handle: (config && config.channelHandle) || '@StonksFinAl',
      tagline: (config && config.brandTagline) || 'FINTECH • РЫНОК • IT'
    },
    settings,
    items,
    queue,
    schedule,
    history: history.slice(0, 300),
    stats: {
      total: items.length,
      counts,
      pendingModeration: 0,
      lastPublishedAt: (state && state.lastPublishedAt) || null,
      lastRunAt: (state && state.lastRunAt) || null,
      nextSlot,
      slotsTracked: Object.keys((state && state.slots) || {}).length
    }
  };
}

export async function loadPanelStore(env) {
  const raw = await getRepoJson(env, PANEL_STORE_PATH, null);
  if (!raw || typeof raw !== 'object') return { version: 1, updatedAt: null, items: [], settings: {} };
  if (!Array.isArray(raw.items)) raw.items = [];
  if (!raw.settings || typeof raw.settings !== 'object') raw.settings = {};
  return raw;
}

export async function savePanelStore(env, store, message = 'chore(final): panel store update') {
  store.version = Number(store.version || 1);
  store.updatedAt = isoNow();
  if (!Array.isArray(store.items)) store.items = [];
  if (!store.settings || typeof store.settings !== 'object') store.settings = {};
  return putRepoJson(env, PANEL_STORE_PATH, store, message);
}

export async function loadAppState(env) {
  return getRepoJson(env, STATE_JSON_PATH, { seenUrls: [], telegramLastIds: {}, publishedPosts: [], slots: {} });
}

export async function saveAppState(env, state, message = 'chore(final): panel state update') {
  return putRepoJson(env, STATE_JSON_PATH, state, message);
}

export async function loadConfig(env) {
  return getRepoJson(env, CONFIG_JSON_PATH, {});
}

export function findItemInStore(store, itemId) {
  return (store.items || []).find((entry) => entry && entry.id === itemId) || null;
}

export function slotDescriptor(slot) {
  return {
    slotKey: slot.slot_key || slot.slotKey,
    label: slot.label || slot.slot_key,
    kind: slot.kind || 'main',
    rubric: slot.rubric || null,
    scheduledFor: slot.scheduled_utc || slot.scheduledFor || null,
    scheduledLabel: slot.scheduled_msk_label || slot.scheduledLabel || slot.slot_key || ''
  };
}

export function assignSlot(store, state, item, preferredSlotKey = null, now = new Date()) {
  const schedule = buildSchedule(now, state, store, 1, 10);
  const occupied = new Set();
  for (const other of (store.items || [])) {
    if (!other || other.id === item.id) continue;
    if (other.status === 'queued' && other.slotKey) occupied.add(String(other.slotKey));
  }
  if (preferredSlotKey) {
    const chosen = schedule.find((slot) => slot.slot_key === preferredSlotKey);
    if (!chosen) throw new Error(`Слот ${preferredSlotKey} не найден в контент-плане`);
    if (occupied.has(chosen.slot_key)) throw new Error(`Слот ${preferredSlotKey} уже занят другим постом очереди`);
    if (['published', 'skipped', 'failed'].includes(chosen.status)) throw new Error(`Слот ${preferredSlotKey} уже обработан`);
    return slotDescriptor(chosen);
  }
  const free = schedule.filter((slot) => {
    if (slot.delta_minutes > 0) return false;
    if (occupied.has(slot.slot_key)) return false;
    if (['published', 'skipped', 'failed'].includes(slot.status)) return false;
    return true;
  });
  if (!free.length) throw new Error('В расписании нет свободных слотов');
  const wanted = deriveSlotKind(item);
  const byKind = wanted === 'poll' || wanted === 'digest'
    ? free.filter((slot) => slot.kind === wanted)
    : free;
  const pool = byKind.length ? byKind : free;
  const mains = pool.filter((slot) => slot.kind === 'main');
  const candidates = mains.length ? mains : pool;
  candidates.sort((a, b) => Math.abs(a.delta_minutes) - Math.abs(b.delta_minutes));
  return slotDescriptor(candidates[0]);
}

export function applySlotToItem(item, slot) {
  item.slotKey = slot.slotKey;
  item.slotLabel = slot.label;
  item.slotKind = slot.kind;
  item.slotRubric = slot.rubric;
  item.scheduledFor = slot.scheduledFor;
  item.scheduled_at = slot.scheduledFor;
  item.scheduledLabel = slot.scheduledLabel;
  if (slot.scheduledFor) {
    const dt = new Date(slot.scheduledFor);
    if (Number.isFinite(dt.getTime())) {
      item.expiresAt = new Date(dt.getTime() + 6 * 3600 * 1000).toISOString();
    }
  }
}

export function clearSlotFromItem(item) {
  for (const key of ['slotKey', 'slotLabel', 'slotKind', 'slotRubric', 'scheduledFor', 'scheduled_at', 'scheduledLabel']) {
    delete item[key];
  }
}

export function validateMediaAsset(media) {
  if (!media || typeof media !== 'object') return null;
  const assetId = media.asset_id || media.assetId;
  if (!assetId) return null;
  const type = media.type === 'video' ? 'video' : 'image';
  return {
    asset_id: String(assetId),
    type,
    mime: String(media.mime || (type === 'video' ? 'video/mp4' : 'image/png')),
    name: String(media.name || ''),
    size: Number(media.size || 0),
    url: `/api/final/media?asset_id=${encodeURIComponent(String(assetId))}`,
    preview: `/api/final/media?asset_id=${encodeURIComponent(String(assetId))}`
  };
}
