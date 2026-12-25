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
