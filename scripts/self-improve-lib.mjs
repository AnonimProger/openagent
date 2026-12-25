#!/usr/bin/env node
/**
 * Pure helpers for the OpenAgent self-improvement pipeline.
 * Kept dependency-free so they can be tested without GitHub or OpenCode.
 */

export const MAIN_BRANCH = process.env.GITHUB_BRANCH || 'main';
export const FEATURE_BRANCH_PREFIX = 'openagent/';
export const DEFAULT_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const MAX_PIPELINE_ROUNDS = 8;
export const DEFAULT_MAX_FIXES = 3;
export const MODEL_ID_RE = /^[A-Za-z0-9._:/-]+$/;

export function validModelId(value) {
  const text = String(value == null ? '' : value).trim();
  if (text.length < 2 || text.length > 120 || text.startsWith('-') || !MODEL_ID_RE.test(text)) return '';
  return text;
}

// Ordered strongest-first. The assistant does not rely on a weaker LLM to pick
// a replacement: a deterministic curated ranking is faster, needs no extra
// provider and still works when the current model (or a weak scout model) is
// unavailable. Version numbers break ties inside a family.
const MODEL_FAMILY_RULES = [
  [/claude[^ ]*opus/i, 100],
  [/gpt[-_ ]?5|(?:^|[/._-])o[345](?:$|[-._/])/i, 98],
  [/claude[^ ]*sonnet/i, 96],
  [/claude/i, 92],
  [/gemini[^ ]*(?:pro|ultra)/i, 93],
  [/gpt[-_ ]?4|(?:^|[/._-])gpt-4/i, 90],
  [/gemini/i, 88],
  [/deepseek[^ ]*(?:r1|reasoner|v4|v3\.[12])/i, 87],
  [/qwen[^ ]*(?:max|3|2\.5)/i, 84],
  [/kimi|moonshot/i, 83],
  [/grok/i, 83],
  [/deepseek/i, 82],
  [/glm[-_ ]?(?:4|5)/i, 81],
  [/minimax/i, 78],
  [/qwen/i, 78],
  [/mistral[^ ]*(?:large|medium)/i, 77],
  [/glm/i, 76],
  [/llama[^ ]*(?:405|70|4)/i, 76],
  [/codestral|devstral/i, 74],
  [/nemotron/i, 72],
  [/llama/i, 70],
  [/mimo/i, 68],
  [/muse/i, 66],
  [/flint/i, 64],
  [/hy4/i, 62],
  [/iceman/i, 60],
  [/big[-_ ]?pickle/i, 58]
];

function parseModelVersion(text) {
  const matches = String(text || '').match(/\d+(?:\.\d+)*/g) || [];
  const parts = [];
  for (const match of matches) {
    const numbers = match.split('.').map((part) => Number(part) || 0);
    if (!parts.length || compareVersionArrays(numbers, parts) > 0) parts.splice(0, parts.length, ...numbers);
  }
  return parts;
}

function compareVersionArrays(a, b) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = Number(a[i] || 0);
    const right = Number(b[i] || 0);
    if (left !== right) return left - right;
  }
  return 0;
}

export function scoreModelCapability(model) {
  const id = String(model && model.id ? model.id : '');
  const text = `${id} ${model && model.name ? model.name : ''}`.toLowerCase();
  let score = 65;
  for (const [pattern, value] of MODEL_FAMILY_RULES) {
    if (pattern.test(text)) {
      score = value;
      break;
    }
  }
  if (/\b(?:opus|ultra|max|pro|super|reason(?:ing)?|thinking|large)\b/.test(text)) score += 4;
  if (/\b(?:coder|code)\b/.test(text)) score += 1;
  if (/\b(?:flash|mini|lite|light|lightning|tiny|small|nano)\b/.test(text)) score -= 3;
  return {
    score,
    version: parseModelVersion(id.replace(/^[^/]*\//, '')),
    family: score
  };
}

export function isModelUsable(model, configuredProviders = []) {
  if (!model || !validModelId(model.id)) return false;
  if (model.providerConfigured === true || model.isFree === true) return true;
  const provider = String(model.provider || model.id.split('/')[0] || '').toLowerCase();
  const configured = new Set((configuredProviders || []).map((item) => String(item || '').toLowerCase()).filter(Boolean));
  if (configured.has(provider)) return true;
  if (provider === 'opencode') return true;
  return false;
}

export function compareModelsByCapability(a, b) {
  const left = scoreModelCapability(a);
  const right = scoreModelCapability(b);
  if (left.score !== right.score) return right.score - left.score;
  const version = compareVersionArrays(right.version, left.version);
  if (version) return version;
  if (Boolean(a && a.isFree) !== Boolean(b && b.isFree)) return a && a.isFree ? -1 : 1;
  return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
}

export function rankCatalogModels(models, options = {}) {
  const configured = options.configuredProviders || [];
  const usableOnly = options.usableOnly !== false;
  const seen = new Set();
  const list = [];
  for (const model of Array.isArray(models) ? models : []) {
    if (!model || typeof model !== 'object') continue;
    const id = validModelId(model.id);
    if (!id || seen.has(id)) continue;
    if (usableOnly && !isModelUsable(model, configured)) continue;
    seen.add(id);
    list.push({ ...model, id });
  }
  list.sort(compareModelsByCapability);
  return list;
}

/**
 * Build an ordered model plan for a task. The requested model stays first
 * while it exists and is usable in the synced catalog; otherwise the smartest
 * available replacement is chosen deterministically and exposed together with
 * the full fallback chain.
 */
export function buildModelPlan(requestedModel, catalog, options = {}) {
  const requested = validModelId(requestedModel);
  const models = catalog && Array.isArray(catalog.models) ? catalog.models : [];
  const configured = catalog && Array.isArray(catalog.configuredProviders)
    ? catalog.configuredProviders
    : (options.configuredProviders || []);
  const rankedAll = rankCatalogModels(models, { configuredProviders: configured, usableOnly: false });
  const rankedUsable = rankCatalogModels(models, { configuredProviders: configured, usableOnly: true });
  const pool = rankedUsable.length ? rankedUsable : rankedAll;
  const modelById = new Map(models.filter((item) => item && validModelId(item.id)).map((item) => [validModelId(item.id), item]));

  let requestedPresent = Boolean(requested);
  let reason = '';
  if (requested && models.length) {
    const entry = modelById.get(requested);
    if (!entry) {
      requestedPresent = false;
      reason = 'model_missing_from_catalog';
    } else if (!isModelUsable(entry, configured)) {
      requestedPresent = false;
      reason = 'model_not_configured';
    }
  }

  const candidateIds = [];
  if (requested && requestedPresent) candidateIds.push(requested);
  for (const item of pool) {
    if (!candidateIds.includes(item.id)) candidateIds.push(item.id);
  }
  if (!candidateIds.length && requested) candidateIds.push(requested);

  const effectiveModel = candidateIds[0] || requested || DEFAULT_MODEL;
  const fallback = Boolean(requested && effectiveModel !== requested);
  if (fallback && !reason) reason = requestedPresent ? 'model_reordered' : 'model_unavailable';
  if (!requested) reason = 'no_model_selected';
  const preferredModels = pool.slice(0, 12).map((item) => item.id);

  return {
    requestedModel: requested,
    effectiveModel,
    candidates: candidateIds.slice(0, 8),
    fallback,
    reason,
    preferredModels,
    rankedModels: pool.slice(0, 20).map((item) => ({
      id: item.id,
      score: scoreModelCapability(item).score
    }))
  };
}

export function isModelUnavailableOutput(text) {
  const value = String(text || '');
  if (!value) return false;
  return /(?:model|модел)[^\n]{0,90}(?:not found|not available|unavailable|does not exist|unknown|invalid|not supported|не найден|недоступн|не поддерживается)|(?:ModelNotFound|ProviderModelNotFound|NoSuchModel|UnknownModel|InvalidModel|ModelNotAvailable|ModelDisabled)|no such model|model[_ ]?error/i.test(value);
}

export function classifyOpenCodeFailure(log, fallbackType = 'runtime_error') {
  if (isModelUnavailableOutput(log)) return 'model_unavailable';
  if (isRateLimitOutput(log)) return 'rate_limit';
  return fallbackType;
}

export function isModelFallbackErrorType(errorType) {
  return errorType === 'rate_limit' || errorType === 'model_unavailable';
}

export function formatPipelineHistory(rounds, maxRounds = 6) {
  if (!Array.isArray(rounds) || !rounds.length) return '';
  const visible = rounds.slice(-maxRounds);
  return visible.map((round) => {
    const parts = [`Раунд ${round.round || '?'} (${round.stage || 'development'})`];
    if (round.model) parts.push(`модель ${round.model}`);
    if (Array.isArray(round.changedFiles) && round.changedFiles.length) {
      parts.push(`файлы: ${round.changedFiles.slice(0, 8).join(', ')}${round.changedFiles.length > 8 ? '…' : ''}`);
    }
    if (round.checks) {
      parts.push(`проверки: ${round.checks.ok ? 'OK' : 'FAIL'}${round.checks.summary ? ` (${String(round.checks.summary).slice(0, 240)})` : ''}`);
    }
    if (round.review) {
      parts.push(`ревью: ${round.review.verdict || (round.review.ok ? 'PASS' : 'FAIL')}${round.review.detail ? ` (${String(round.review.detail).slice(0, 240)})` : ''}`);
    }
    if (round.error) parts.push(`ошибка: ${String(round.error).slice(0, 240)}`);
    return `- ${parts.join(' · ')}`;
  }).join('\n');
}

export function formatAttemptHistory(attempts, maxAttempts = 4) {
  if (!Array.isArray(attempts) || !attempts.length) return '';
  return attempts.slice(-maxAttempts).map((attempt, index) => {
    const parts = [`Попытка ${attempt.attempt || index + 1}`];
    if (attempt.model) parts.push(`модель ${attempt.model}`);
    if (attempt.errorType) parts.push(`причина ${attempt.errorType}`);
    if (attempt.errorSnippet) parts.push(String(attempt.errorSnippet).slice(0, 280));
    if (attempt.branch) parts.push(`ветка ${attempt.branch}`);
    return `- ${parts.join(' · ')}`;
  }).join('\n');
}

export function safeBranchSlug(value, fallback = 'task') {
  const raw = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48);
  return raw || fallback;
}

/**
 * Create a deterministic, isolated branch name for one task attempt.
 * Every attempt gets its own branch so a failed attempt can never be mistaken
 * for a green one, while the request id still makes the branch easy to find.
 */
export function makeFeatureBranchName(task = {}, runId = 0, attempt = 1) {
  const kind = task && task.selfImprove ? 'self-improve' : 'task';
  const slug = safeBranchSlug(task && task.requestId, task && task.selfImprove ? 'daily' : 'edit');
  const runPart = String(runId || 0).replace(/[^0-9]/g, '').slice(-10) || 'run';
  const attemptPart = Math.max(1, Number(attempt) || 1);
  return `${FEATURE_BRANCH_PREFIX}${kind}-${slug}-${runPart}-a${attemptPart}`.slice(0, 100);
}

export function isRateLimitOutput(text) {
  return /Free usage limit reached|Too Many Requests|rate limit|quota|\b429\b/i.test(String(text || ''));
}

/**
 * Parse the final verdict of the read-only reviewer agent.
 * Fail closed: no recognizable verdict means "not passed".
 */
export function parseReviewVerdict(output) {
  const clean = String(output == null ? '' : output)
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '');
  const re = /(?:VERDICT|\u0412\u0415\u0420\u0414\u0418\u041a\u0422)\s*:\s*(PASS|FAIL|\u041f\u0420\u041e\u0419\u0414\u0415\u041d\u041e|\u041f\u0420\u041e\u0412\u0410\u041b)(?:\s*[:\-]?\s*([^\n]*))?/gi;
  const matches = Array.from(clean.matchAll(re));
  if (matches.length) {
    const last = matches[matches.length - 1];
    const token = String(last[1] || '').toUpperCase();
    const pass = token === 'PASS' || token === '\u041f\u0420\u041e\u0419\u0414\u0415\u041d\u041e';
    return {
      parsed: true,
      pass,
      detail: String(last[2] || '').trim() || (pass ? 'PASS' : 'FAIL')
    };
  }

  const jsonMatches = Array.from(clean.matchAll(/\{[^{}]*"verdict"\s*:\s*"(pass|fail)"[^{}]*\}/gi));
  if (jsonMatches.length) {
    const last = jsonMatches[jsonMatches.length - 1];
    try {
      const parsed = JSON.parse(last[0]);
      const pass = String(parsed.verdict || '').toLowerCase() === 'pass';
      return {
        parsed: true,
        pass,
        detail: String(parsed.reason || parsed.detail || parsed.issues || (pass ? 'PASS' : 'FAIL')).slice(0, 600)
      };
    } catch (e) {
      // Fall through to the conservative default.
    }
  }

  return { parsed: false, pass: false, detail: 'Проверяющий не вернул VERDICT: PASS' };
}

export const SELF_IMPROVE_SCOPE_RULES = [
  'Полный доступ к проекту: в режиме редактирования и самоулучшения разрешено изменять и удалять любые файлы, включая functions/, .github/workflows/*, scripts/agent-runner.mjs, opencode.json, opencode_catalog.json и index.html.',
  'В режиме чата (без явного запроса на изменение системы) изменять файлы проекта запрещено — только ответ пользователю в last_reply.json.',
  'Не раскрывай и не сохраняй секреты и значения переменных окружения. Не добавляй обязательных внешних сервисов, KV или D1; Telegram-секреты допустимы только в шагах публикации и алертов GitHub Actions, медиа хранится в приватном draft release final-media-vault.',
  'Не переключай ветки и не делай git push/merge в main: раннер сам создаёт отдельную ветку, запускает тесты, независимую проверку и смержит только зелёные изменения.'
].join(' ');

export function buildReviewPrompt({ taskPrompt, reply, diffStat, diff, log, checks, baseBranch, pipelineHistory }) {
  const diffText = String(diff || '').slice(0, 60000);
  const checkLines = (checks && Array.isArray(checks.checks) ? checks.checks : [])
    .map((check) => `${check.ok ? 'PASS' : 'FAIL'} ${check.name}${check.error ? `: ${check.error}` : ''}`)
    .join('\n');
  const historyText = formatPipelineHistory(pipelineHistory || []);
  return [
    'РЕЖИМ РАБОТЫ: НЕЗАВИСИМАЯ ПРОВЕРКА (ТОЛЬКО ЧТЕНИЕ).',
    'Ты независимый ревьюер и тестировщик. Ничего не изменяй, не создавай и не удаляй файлы, не запускай git commit/push. Только читай код и проверяй результат.',
    `Ветка с изменениями будет смержена в ${baseBranch || MAIN_BRANCH} только если ты подтвердишь полноту и безопасность работы.`,
    '',
    'ИСХОДНАЯ ЗАДАЧА:',
    String(taskPrompt || '').slice(0, 12000),
    '',
    'ОТЧЁТ ИСПОЛНИТЕЛЯ (last_reply.json):',
    JSON.stringify(reply || {}, null, 2).slice(0, 6000),
    '',
    'КОММИТЫ ВЕТКИ:',
    String(log || '').slice(0, 6000),
    '',
    'DIFF STAT:',
    String(diffStat || '').slice(0, 6000),
    '',
    'ИСТОРИЯ РАУНДОВ РАЗРАБОТКИ И ТЕСТИРОВАНИЯ (учитывай, что исправления могли занять несколько этапов подряд):',
    historyText || 'первый раунд',
    '',
    'АВТОМАТИЧЕСКИЕ ПРОВЕРКИ:',
    checkLines || 'нет',
    '',
    'DIFF (может быть сокращён; при необходимости читай файлы в репозитории):',
    diffText || 'нет',
    '',
    'Проверь строго:',
    '1) Все требования исходной задачи выполнены, нет заглушек, TODO вместо реализации, обрывков и незавершённых правок.',
    '2) Изменения согласованы с остальным проектом; тесты не ослаблены и не удалены ради прохождения.',
    '3) Нет секретов, отключения проверок, фиктивных тестов или опасных обходов.',
    '4) Если задача — самоулучшение, изменение действительно полезно, завершено и покрыто проверками.',
    '5) Если чего-то не хватает, верни FAIL со списком конкретных исправлений.',
    '',
    'Последней строкой ответа строго напиши одно из:',
    'VERDICT: PASS',
    'VERDICT: FAIL: <краткая причина и что исправить>'
  ].join('\n');
}
