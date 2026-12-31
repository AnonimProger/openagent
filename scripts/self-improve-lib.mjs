#!/usr/bin/env node
/**
 * Pure helpers for the OpenAgent self-improvement pipeline.
 * Kept dependency-free so they can be tested without GitHub or OpenCode.
 */

export const MAIN_BRANCH = process.env.GITHUB_BRANCH || 'main';
export const FEATURE_BRANCH_PREFIX = 'openagent/';

export function safeBranchSlug(value, fallback = 'task') {
  const raw = String(value == null ? '' : value)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    // Git rejects ".." and component names ending with ".lock".
    .replace(/\.{2,}/g, '.')
    .replace(/\.lock$/g, '')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 48)
    .replace(/\.{2,}/g, '.')
    .replace(/\.lock$/g, '')
    .replace(/^[-.]+|[-.]+$/g, '');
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
 * Detect a missing/unavailable model or provider (as opposed to a transient
 * rate limit or a normal task failure). Used to fail over to the next ranked
 * model instead of failing the whole task.
 */
export function isModelUnavailableOutput(text) {
  const value = String(text || '');
  if (!value) return false;
  return /(?:model|models?\/[^\s]+|provider)[^\n]{0,140}(?:not found|unknown|unavailable|not available|does not exist|not supported|not configured|no endpoints|no such)|no such model|unknown model|invalid model|model\s+['"`]?[^\s'"`]+['"`]?\s+(?:was\s+)?not\s+found/i.test(value);
}

export const DEFAULT_FALLBACK_MODEL = 'opencode/deepseek-v4.1-flash-free';
export const DEFAULT_MODEL_UPGRADE_THRESHOLD = 8;

const MODEL_FAMILY_RULES = [
  [/(?:^|[-_/ ])claude(?:[-_/ ]|$).*opus|claude-opus|opus/, 45],
  [/(?:^|[-_/ ])(?:gpt-?5|gpt-?4\.?1|o[34])(?:[-_/ ]|$)/, 40],
  [/(?:^|[-_/ ])gemini(?:[-_/ ]|$).*pro|gemini-pro/, 35],
  [/(?:^|[-_/ ])deepseek(?:[-_/ ]|$)/, 30],
  [/(?:^|[-_/ ])grok(?:[-_/ ]|$)/, 24],
  [/(?:^|[-_/ ])(?:qwen|llama|mistral|nemotron|command|kimi|glm|mimo|minimax)(?:[-_/ ]|$)/, 16]
];

function normalizeModelId(value) {
  const id = String(value || '').trim();
  if (!id || id.length < 2 || id.length > 120 || id.startsWith('-')) return '';
  if (!/^[A-Za-z0-9._:/-]+$/.test(id)) return '';
  return id;
}

function parseModelVersion(text) {
  const matches = String(text || '').toLowerCase().matchAll(/(?:^|[-_/ ])v?(\d+)(?:\.(\d+))?/g);
  let best = 0;
  for (const match of matches) {
    const major = Number(match[1]) || 0;
    const minor = Number(match[2]) || 0;
    const value = major * 10 + minor;
    if (value > best) best = value;
  }
  return best;
}

/**
 * Heuristic "intelligence" score for a model id/name. It is deterministic and
 * dependency-free so catalog sync, failover and tests agree on the ranking.
 * Version and flagship/size hints dominate; availability hints break ties.
 */
export function scoreModelIntelligence(model) {
  const id = model && typeof model === 'object' ? String(model.id || '') : String(model || '');
  if (!normalizeModelId(id)) return -Infinity;
  const name = model && typeof model === 'object' && model.name ? String(model.name) : id;
  const text = `${id} ${name}`.toLowerCase();
  let score = 40;
  score += Math.min(80, parseModelVersion(text) * 1.5);
  for (const [re, bonus] of MODEL_FAMILY_RULES) {
    if (re.test(text)) {
      score += bonus;
      break;
    }
  }
  if (/(?:^|[-_/ ])(?:opus|pro|max|ultra|super|reasoner|thinking)(?:[-_/ ]|$)/.test(text)) score += 15;
  if (/(?:^|[-_/ ])(?:mini|lite|flash|nano|small|tiny|fast|lightning|turbo)(?:[-_/ ]|$)/.test(text)) score -= 18;
  if (model && typeof model === 'object') {
    if (model.providerConfigured) score += 6;
    if (model.isFree) score += 3;
    if (String(model.provider || id.split('/')[0] || '').toLowerCase() === 'opencode') score += 2;
  }
  return Math.round(score * 100) / 100;
}

export function rankModels(models) {
  const seen = new Set();
  const ranked = [];
  for (const model of Array.isArray(models) ? models : []) {
    const id = normalizeModelId(model && typeof model === 'object' ? model.id : model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const normalized = model && typeof model === 'object' ? { ...model, id } : { id };
    ranked.push({ ...normalized, score: scoreModelIntelligence(normalized) });
  }
  ranked.sort((a, b) => (b.score - a.score) || a.id.localeCompare(b.id));
  return ranked;
}

/**
 * Pick the most intelligent available model while avoiding churn: the current
 * default is kept unless a newly discovered model is clearly better. Missing
 * current defaults are replaced immediately. Returns an ordered failover list.
 */
export function selectDefaultModel(models, options = {}) {
  const ranked = rankModels(models);
  const currentDefault = normalizeModelId(options.currentDefault);
  const fallbackDefault = normalizeModelId(options.fallbackDefault) || DEFAULT_FALLBACK_MODEL;
  if (!ranked.length) {
    const defaultModel = currentDefault || fallbackDefault;
    return {
      defaultModel,
      fallbackModels: [],
      reason: 'no_models',
      action: 'fallback',
      previousDefaultModel: currentDefault,
      ranking: []
    };
  }
  const currentEntry = currentDefault ? ranked.find((item) => item.id === currentDefault) : null;
  const top = ranked[0];
  let chosen = top;
  let reason = 'selected_best';
  let action = 'selected';
  if (currentEntry) {
    if (currentEntry.id === top.id) {
      chosen = currentEntry;
      reason = 'current_is_best';
      action = 'kept';
    } else {
      const threshold = Number.isFinite(Number(options.upgradeThreshold))
        ? Number(options.upgradeThreshold)
        : DEFAULT_MODEL_UPGRADE_THRESHOLD;
      const gap = top.score - currentEntry.score;
      if (gap >= threshold) {
        chosen = top;
        reason = `upgraded_by_${Math.round(gap * 100) / 100}`;
        action = 'upgraded';
      } else {
        chosen = currentEntry;
        reason = 'current_within_threshold';
        action = 'kept';
      }
    }
  } else if (currentDefault) {
    reason = 'current_unavailable';
    action = 'replaced';
  }
  const maxFallbacks = Math.max(1, Math.min(20, Number(options.maxFallbacks) || 8));
  const fallbackModels = ranked
    .filter((item) => item.id !== chosen.id)
    .map((item) => item.id)
    .slice(0, maxFallbacks);
  return {
    defaultModel: chosen.id,
    fallbackModels,
    reason,
    action,
    previousDefaultModel: currentDefault,
    ranking: ranked.slice(0, maxFallbacks + 1).map((item) => ({
      id: item.id,
      score: item.score,
      isFree: Boolean(item.isFree),
      providerConfigured: Boolean(item.providerConfigured)
    }))
  };
}

/**
 * Build the catalog object written by `sync_models`.
 *
 * Freshly discovered models are ranked to pick the default model (keeping the
 * current default unless a better one is clearly ahead) and an ordered failover
 * list. When discovery fails and the existing catalog is non-empty, the
 * previous models/agents are preserved while the selection metadata is still
 * refreshed. The function is pure and dependency-free to keep catalog sync
 * deterministic and testable without GitHub or OpenCode.
 */
export function buildSyncedCatalog(options = {}) {
  const existing = options.existing && typeof options.existing === 'object' && !Array.isArray(options.existing)
    ? options.existing
    : null;
  const freshModels = Array.isArray(options.models) ? options.models : [];
  const existingModels = existing && Array.isArray(existing.models) ? existing.models : [];
  const models = freshModels.length ? freshModels : existingModels;
  const freshAgents = Array.isArray(options.agents) ? options.agents : [];
  const existingAgents = existing && Array.isArray(existing.agents) ? existing.agents : [];
  const agents = freshAgents.length ? freshAgents : existingAgents;
  const selection = selectDefaultModel(models, {
    currentDefault: existing && existing.defaultModel,
    fallbackDefault: options.fallbackDefault,
    upgradeThreshold: options.upgradeThreshold
  });
  const updatedAt = options.updatedAt || new Date().toISOString();
  const cliVersion = options.cliVersion || (existing && existing.cliVersion) || '';
  const configuredProviders = freshModels.length
    ? (Array.isArray(options.configuredProviders) ? options.configuredProviders : [])
    : (existing && Array.isArray(existing.configuredProviders)
      ? existing.configuredProviders
      : (Array.isArray(options.configuredProviders) ? options.configuredProviders : []));
  const defaultAgent = String(options.defaultAgent || (existing && existing.defaultAgent) || 'build').trim() || 'build';
  const base = !freshModels.length && existing ? { ...existing } : {};
  return {
    ...base,
    version: Number((existing && existing.version) || 1),
    syncId: options.syncId != null ? String(options.syncId) : (existing && existing.syncId) || '',
    updatedAt,
    cliVersion,
    defaultModel: selection.defaultModel,
    defaultAgent,
    configuredProviders,
    models,
    agents,
    fallbackModels: selection.fallbackModels,
    lastSyncError: options.lastSyncError ? String(options.lastSyncError) : null,
    modelSelection: {
      action: selection.action,
      reason: selection.reason,
      previousDefaultModel: selection.previousDefaultModel || '',
      threshold: Number.isFinite(Number(options.upgradeThreshold))
        ? Number(options.upgradeThreshold)
        : DEFAULT_MODEL_UPGRADE_THRESHOLD,
      updatedAt
    }
  };
}

/**
 * Build an ordered model chain for one task. A requested model is used first
 * only if the catalog still lists it; otherwise the chain starts with the
 * catalog default / best ranked model, followed by fallbacks.
 */
export function buildModelCandidates(options = {}) {
  const catalogModels = Array.isArray(options.catalogModels) ? options.catalogModels : [];
  const available = new Set();
  for (const model of catalogModels) {
    const id = normalizeModelId(model && typeof model === 'object' ? model.id : model);
    if (id) available.add(id);
  }
  const requested = normalizeModelId(options.requestedModel);
  const catalogDefault = normalizeModelId(options.catalogDefault);
  const fallbackDefault = normalizeModelId(options.fallbackDefault) || DEFAULT_FALLBACK_MODEL;
  const explicitFallbacks = Array.isArray(options.fallbackModels) ? options.fallbackModels : [];
  const rankedIds = rankModels(catalogModels).map((item) => item.id);
  const candidates = [];
  const seen = new Set();
  const add = (value) => {
    const id = normalizeModelId(value);
    if (!id || seen.has(id)) return;
    if (available.size && !available.has(id)) return;
    seen.add(id);
    candidates.push(id);
  };

  const missingRequested = Boolean(requested && available.size && !available.has(requested));
  if (!missingRequested) add(requested);
  if (catalogDefault) add(catalogDefault);
  if (!candidates.length && !available.size && requested) add(requested);
  for (const id of explicitFallbacks) add(id);
  for (const id of rankedIds) add(id);
  if (!available.size) add(catalogDefault);
  if (!available.size) add(fallbackDefault);
  if (!candidates.length && requested) add(requested);
  if (!candidates.length) candidates.push(requested || catalogDefault || fallbackDefault);

  return {
    model: candidates[0],
    candidates,
    requestedModel: requested,
    missingRequested,
    fallbackFrom: requested && candidates[0] !== requested ? requested : ''
  };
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

export function formatIterationHistory(history, maxEntries = 10) {
  const list = Array.isArray(history) ? history.slice(-maxEntries) : [];
  if (!list.length) return 'Пока нет предыдущих раундов.';
  return list.map((item, index) => {
    const round = item && item.round != null ? item.round : index + 1;
    const stage = item && item.stage ? item.stage : 'iteration';
    const lines = [`Раунд ${round} (${stage}): статус ${item && item.status ? item.status : 'неизвестно'}`];
    if (item && item.model) lines.push(`Модель: ${item.model}`);
    if (item && Array.isArray(item.changedFiles) && item.changedFiles.length) {
      lines.push(`Изменённые файлы: ${item.changedFiles.slice(0, 12).join(', ')}${item.changedFiles.length > 12 ? ' …' : ''}`);
    }
    if (item && item.checksSummary) lines.push(`Проверки: ${item.checksSummary}`);
    if (item && item.reviewDetail) lines.push(`Ревью: ${item.reviewDetail}`);
    if (item && item.failure) lines.push(`Что исправить: ${item.failure}`);
    return lines.join('\n');
  }).join('\n\n');
}

/**
 * Build the next developer-round prompt after a failed automated test or
 * read-only review. The full iteration history is passed to the next agent so
 * it knows what was already tried and can continue fixing for as many rounds
 * as the runner allows instead of restarting from scratch.
 */
export function buildIterationFixPrompt(options = {}) {
  const task = options.task || {};
  const failure = options.failure || {};
  const requestId = options.requestId || (task.requestId != null ? String(task.requestId) : '');
  const originalPrompt = String(task.prompt || '').trim()
    || (task.selfImprove
      ? 'Проведи ежедневное автономное улучшение OpenAgent: изучи состояние репозитория, тесты, документацию, последние отчёты и найди одну самую полезную безопасную доработку; реализуй её полностью, добавь или обнови тесты и документацию, проверь результат.'
      : '');
  const failureType = failure.errorType || 'verification_failed';
  const stage = failure.stage === 'review'
    ? 'независимое read-only ревью'
    : failure.stage === 'no_changes'
      ? 'отсутствие реальных изменений'
      : 'автоматические проверки и тесты';
  const reason = String(failure.errorSnippet || 'проверка не пройдена').slice(0, 2400);
  const round = options.round != null ? Number(options.round) : null;
  const maxRounds = options.maxRounds != null ? Number(options.maxRounds) : null;
  const roundNote = round && maxRounds ? `Текущий раунд исправления ${round} из ${maxRounds}. ` : '';
  const parts = [
    'РЕЖИМ РАБОТЫ: ИСПРАВЛЕНИЕ ПО ИТОГАМ ПРОВЕРКИ.',
    `${roundNote}Предыдущая реализация не прошла этап «${stage}» (${failureType}). Исправь все указанные проблемы в текущей ветке, не отключая и не ослабляя тесты и проверки.`,
    'Ты можешь выполнять в одном раунде столько последовательных правок и локальных проверок, сколько нужно для завершённого результата. Если исправление требует нескольких связанных изменений, сделай их все; после твоего раунда раннер снова запустит тесты и независимое ревью.',
    '',
    'ПРИЧИНА ПОСЛЕДНЕГО ПРОВАЛА:',
    reason,
    '',
    'ИСТОРИЯ ПРЕДЫДУЩИХ РАУНДОВ (учитывай её, не повторяй уже неудачные попытки):',
    formatIterationHistory(options.history),
    '',
    'ИСХОДНАЯ ЗАДАЧА:',
    originalPrompt,
    '',
    `После исправлений обязательно обнови last_reply.json в корне репозитория с "id": "${requestId || '<requestId>'}" и "mode": "edit", "status": "ok", "reply": "что исправлено".`,
    'Не выполняй git commit, git push, git merge и не переключай ветки — этим управляет раннер.'
  ];
  if (options.scopeRules) parts.push(String(options.scopeRules));
  return parts.filter(Boolean).join('\n');
}

export function buildReviewPrompt({ taskPrompt, reply, diffStat, diff, log, checks, baseBranch }) {
  const diffText = String(diff || '').slice(0, 60000);
  const checkLines = (checks && Array.isArray(checks.checks) ? checks.checks : [])
    .map((check) => `${check.ok ? 'PASS' : 'FAIL'} ${check.name}${check.error ? `: ${check.error}` : ''}`)
    .join('\n');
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
