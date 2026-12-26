import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runProjectVerification } from './verify-project.mjs';
import {
  DEFAULT_FALLBACK_MODEL,
  MAIN_BRANCH,
  SELF_IMPROVE_SCOPE_RULES,
  buildIterationFixPrompt,
  buildModelCandidates,
  buildReviewPrompt,
  isModelUnavailableOutput,
  isRateLimitOutput,
  makeFeatureBranchName,
  parseReviewVerdict,
  selectDefaultModel
} from './self-improve-lib.mjs';

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO_FULL = process.env.GITHUB_REPOSITORY || '';
const RUN_ID = Number(process.env.GITHUB_RUN_ID || 0);
const ATTEMPT_NUM = Number(process.env.ATTEMPT_NUM || 1);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 3);
const INITIAL_PAYLOAD_B64 = process.env.INITIAL_PAYLOAD_B64 || '';
const WARM_TTL_SEC = Number(process.env.WARM_TTL_SEC || 300);
const OPENCODE_TIMEOUT_SEC = Math.max(600, Number(process.env.OPENCODE_TIMEOUT_SEC || 600));
const REVIEW_TIMEOUT_SEC = Math.max(240, Number(process.env.REVIEW_TIMEOUT_SEC || 240));
const RAW_SELF_IMPROVE_MAX_FIXES = Number(process.env.SELF_IMPROVE_MAX_FIXES);
const SELF_IMPROVE_MAX_FIXES = Math.max(
  0,
  Math.min(10, Number.isFinite(RAW_SELF_IMPROVE_MAX_FIXES) ? RAW_SELF_IMPROVE_MAX_FIXES : 5)
);
const SELF_IMPROVE_REVIEW = String(process.env.SELF_IMPROVE_REVIEW || '1').trim() !== '0';
const OPENCODE_REVIEW_AGENT = process.env.OPENCODE_REVIEW_AGENT || 'plan';
const BUSY_HOLD_MS = Math.max(600000, (OPENCODE_TIMEOUT_SEC + 180) * 1000);
const ENV_OPENCODE_MODEL = process.env.OPENCODE_MODEL || '';
const OPENCODE_AGENT = process.env.OPENCODE_AGENT || 'build';
const OUTPUT_FILE = process.env.GITHUB_OUTPUT || '';
const WORKSPACE = process.cwd();
const CATALOG_PATH = path.join(WORKSPACE, 'opencode_catalog.json');
const AGENT_SECRET_ENV_KEYS = [
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_PAT',
  'ADMIN_SECRET',
  'CLOUDFLARE_API_TOKEN',
  'TG_BOT_TOKEN',
  'TG_CHANNEL_ID',
  'TG_TEST_CHANNEL_ID',
  'ACTIONS_RUNTIME_TOKEN',
  'ACTIONS_ID_TOKEN_REQUEST_TOKEN'
];

function buildAgentEnv() {
  const env = { ...process.env };
  for (const key of AGENT_SECRET_ENV_KEYS) delete env[key];
  // Keep Python checks from dirtying tracked __pycache__ files.
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

const API_BASE = 'https://api.github.com';
const QUEUE_TITLE = '[OpenAgent Runtime Queue]';
const QUEUE_LABEL = 'openagent-queue';
const MODEL_RE = /^[A-Za-z0-9._:/-]+$/;
const AGENT_RE = /^[A-Za-z0-9._-]+$/;

const PROVIDER_ENV_KEYS = {
  opencode: ['OPENCODE_API_KEY', 'OPENCODE_API_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  gemini: ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  groq: ['GROQ_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  xai: ['XAI_API_KEY'],
  mistral: ['MISTRAL_API_KEY'],
  cohere: ['COHERE_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  perplexity: ['PERPLEXITY_API_KEY'],
  azure: ['AZURE_OPENAI_API_KEY'],
  'amazon-bedrock': ['AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN_BEDROCK'],
  bedrock: ['AWS_ACCESS_KEY_ID', 'AWS_BEARER_TOKEN_BEDROCK'],
  github: ['GITHUB_MODELS_TOKEN'],
  fireworks: ['FIREWORKS_API_KEY'],
  deepinfra: ['DEEPINFRA_API_KEY'],
  cerebras: ['CEREBRAS_API_KEY'],
  nebius: ['NEBIUS_API_KEY'],
  alibaba: ['DASHSCOPE_API_KEY'],
  siliconflow: ['SILICONFLOW_API_KEY'],
  venice: ['VENICE_API_KEY'],
  requesty: ['REQUESTY_API_KEY'],
  helicone: ['HELICONE_API_KEY']
};

const SCOPE_SUFFIX = SELF_IMPROVE_SCOPE_RULES;
const SYSTEM_SUFFIX = process.env.AGENT_SYSTEM_SUFFIX || SCOPE_SUFFIX;

const DAILY_SELF_IMPROVE_FALLBACK = 'Проведи ежедневное автономное улучшение OpenAgent: изучи состояние репозитория, тесты, документацию, последние отчёты и найди одну самую полезную безопасную доработку; реализуй её полностью, добавь или обнови тесты и документацию, проверь результат.';
const SELF_IMPROVE_PREFIX = [
  'РЕЖИМ РАБОТЫ: АВТОНОМНОЕ УЛУЧШЕНИЕ СИСТЕМЫ (self-improve).',
  'Ты выполняешь автономную доработку проекта по запросу пользователя или ежедневному расписанию. Сам принимай инженерные решения, но не добавляй внешние сервисы, секреты и обязательные переменные окружения.',
  'Реализуй задачу полностью, обнови или добавь тесты и документацию, проверь результат. Раннер затем выполнит тесты, независимую проверку и смержит зелёные изменения из отдельной ветки в main; красные изменения в main не попадут.',
  SELF_IMPROVE_SCOPE_RULES
].join('\n');

let cachedQueueIssue = null;
let issuesAvailable = true;
let lastCommentId = 0;
let currentSyncStatus = null;
const processedRequests = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max = 400) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function sanitizeAnsi(value) {
  return String(value == null ? '' : value)
    .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001B[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

function validateModelArg(value) {
  if (value == null || String(value).trim() === '') return { ok: true, value: '' };
  const entered = String(value).trim();
  if (entered.length < 2 || entered.length > 120 || entered.startsWith('-') || !MODEL_RE.test(entered)) {
    return { ok: false, value: entered };
  }
  return { ok: true, value: entered };
}

function validateAgentArg(value) {
  if (value == null || String(value).trim() === '') return { ok: true, value: '' };
  const entered = String(value).trim();
  if (entered.length < 1 || entered.length > 64 || entered.startsWith('-') || !AGENT_RE.test(entered)) {
    return { ok: false, value: entered };
  }
  return { ok: true, value: entered };
}

function getCatalogModels() {
  const catalog = readExistingCatalog();
  const models = catalog && Array.isArray(catalog.models) ? catalog.models : [];
  const agents = catalog && Array.isArray(catalog.agents) ? catalog.agents : [];
  return {
    catalog,
    models,
    agents,
    defaultModel: catalog && catalog.defaultModel ? String(catalog.defaultModel).trim() : '',
    fallbackModels: catalog && Array.isArray(catalog.fallbackModels) ? catalog.fallbackModels : []
  };
}

function resolveTaskModelAgent(task) {
  const requestedRaw = task && task.model ? task.model : ENV_OPENCODE_MODEL;
  const modelCheck = validateModelArg(requestedRaw);
  if (!modelCheck.ok) {
    return { ok: false, error: `Некорректная модель: ${truncate(modelCheck.value, 80)}` };
  }
  const agentCheck = validateAgentArg(task && task.agent ? task.agent : OPENCODE_AGENT);
  if (!agentCheck.ok) {
    return { ok: false, error: `Некорректный агент: ${truncate(agentCheck.value, 80)}` };
  }
  const catalogInfo = getCatalogModels();
  const chain = buildModelCandidates({
    catalogModels: catalogInfo.models,
    requestedModel: modelCheck.value,
    catalogDefault: catalogInfo.defaultModel,
    fallbackModels: catalogInfo.fallbackModels,
    fallbackDefault: DEFAULT_FALLBACK_MODEL
  });

  let agent = agentCheck.value || OPENCODE_AGENT || 'build';
  let agentFallbackFrom = '';
  if (catalogInfo.agents.length && !catalogInfo.agents.some((item) => item && item.id === agent)) {
    const fallbackAgent = catalogInfo.agents.find((item) => item && item.id === 'build')
      || catalogInfo.agents.find((item) => item && item.id)
      || null;
    if (fallbackAgent && fallbackAgent.id) {
      agentFallbackFrom = agent;
      agent = fallbackAgent.id;
    }
  }
  if (chain.fallbackFrom || chain.missingRequested) {
    console.log(
      `[runner] model ${truncate(chain.fallbackFrom || chain.requestedModel, 80)} unavailable in catalog; ` +
      `using ${chain.model} (candidates: ${chain.candidates.slice(0, 4).join(', ')})`
    );
  }
  if (agentFallbackFrom) {
    console.log(`[runner] agent ${truncate(agentFallbackFrom, 64)} unavailable in catalog; using ${agent}`);
  }
  return {
    ok: true,
    model: chain.model,
    fallbackModels: chain.candidates,
    requestedModel: chain.requestedModel,
    modelFallbackFrom: chain.fallbackFrom || (chain.missingRequested ? chain.requestedModel : ''),
    agent,
    agentFallbackFrom
  };
}

const TASK_METADATA_DIR = '.openagent';
const TASK_METADATA_FILE = '.openagent/task.json';
const DEFAULT_MAX_CONTINUATIONS = 3;
const RAW_CONTINUATION_MAX = Number(process.env.CONTINUATION_MAX_COUNT);
const DEFAULT_MAX_CONTINUATIONS_VALUE = Number.isFinite(RAW_CONTINUATION_MAX)
  ? Math.max(0, Math.min(20, RAW_CONTINUATION_MAX))
  : DEFAULT_MAX_CONTINUATIONS;

function isInternalTaskFile(file) {
  const value = String(file || '').replace(/\\/g, '/');
  return value === TASK_METADATA_FILE || value.startsWith(`${TASK_METADATA_DIR}/`);
}

function normalizeResumeBranch(value) {
  const branch = String(value == null ? '' : value).trim();
  if (!branch || branch.length > 200) return '';
  if (!/^openagent\/[A-Za-z0-9._/-]+$/.test(branch)) return '';
  if (branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) return '';
  return branch;
}

function taskMetadataFsPath() {
  return path.join(WORKSPACE, TASK_METADATA_DIR, 'task.json');
}

function readTaskMetadata() {
  try {
    const file = taskMetadataFsPath();
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    console.warn(`[runner] failed to read task metadata: ${err.message}`);
    return null;
  }
}

function writeTaskMetadata(metadata) {
  try {
    fs.mkdirSync(path.join(WORKSPACE, TASK_METADATA_DIR), { recursive: true });
    fs.writeFileSync(taskMetadataFsPath(), `${JSON.stringify(metadata, null, 2)}\n`, 'utf8');
    return true;
  } catch (err) {
    console.warn(`[runner] failed to write task metadata: ${err.message}`);
    return false;
  }
}

function commitTaskMetadata(message) {
  runGit(['add', '--', TASK_METADATA_FILE]);
  const staged = stagedFiles();
  if (!staged.includes(TASK_METADATA_FILE)) return { ok: true, changed: false };
  const commit = runGit(['commit', '-m', message], { timeout: 120000 });
  if (commit.status !== 0) {
    return { ok: false, error: commit.stderr || commit.stdout || 'task metadata commit failed' };
  }
  return { ok: true, changed: true };
}

function buildInitialTaskMetadata(task, branch, baseSha) {
  const now = new Date().toISOString();
  const meta = {
    version: 1,
    requestId: task && task.requestId != null ? String(task.requestId).trim() : '',
    branch,
    baseSha: baseSha || '',
    mode: task && task.mode === 'chat' ? 'chat' : 'edit',
    selfImprove: Boolean(task && task.selfImprove),
    prompt: String((task && task.prompt) || ''),
    status: 'running',
    attempts: 1,
    continuations: 0,
    maxContinuations: DEFAULT_MAX_CONTINUATIONS_VALUE,
    runId: RUN_ID,
    createdAt: now,
    updatedAt: now,
    lastAttemptAt: now
  };
  for (const key of ['model', 'agent', 'source', 'forceUpgrade', 'syncId']) {
    if (task && task[key] != null && String(task[key]).trim() !== '') meta[key] = task[key];
  }
  return meta;
}

function hydrateTaskFromMetadata(task, metadata) {
  if (!task || !metadata) return;
  if (!String(task.prompt || '').trim() && metadata.prompt) task.prompt = String(metadata.prompt);
  if (metadata.mode === 'edit' && task.mode !== 'chat') task.mode = 'edit';
  if (metadata.selfImprove && task.mode !== 'chat') task.selfImprove = true;
  if ((!task.requestId || !String(task.requestId).trim()) && metadata.requestId) task.requestId = String(metadata.requestId);
  for (const key of ['model', 'agent', 'source']) {
    if ((task[key] == null || String(task[key]).trim() === '') && metadata[key] != null) task[key] = metadata[key];
  }
  if (metadata.forceUpgrade && !task.forceUpgrade) task.forceUpgrade = true;
}

function ensureCommitAvailable(ref) {
  if (!ref) return false;
  return runGit(['cat-file', '-e', `${ref}^{commit}`], { auth: false, timeout: 30000 }).status === 0;
}

function fetchRemoteBranch(branch) {
  const fetch = runGit(['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeout: 120000 });
  if (fetch.status === 0) return { ok: true };
  return { ok: false, error: fetch.stderr || fetch.stdout || `git fetch ${branch} failed` };
}

function markCancelledBranch(task, branch) {
  if (!branch) return { ok: false };
  try {
    const meta = readTaskMetadata() || buildInitialTaskMetadata(task, branch, '');
    const now = new Date().toISOString();
    meta.status = 'cancelled';
    meta.cancelledAt = now;
    meta.updatedAt = now;
    meta.lastErrorType = 'user_aborted';
    meta.lastError = 'Задача отменена пользователем.';
    meta.runId = RUN_ID;
    writeTaskMetadata(meta);
    const committed = commitTaskMetadata(`chore: cancel openagent task metadata (${meta.requestId || 'unknown'}) [skip ci]`);
    if (!committed.ok) console.warn(`[runner] failed to commit cancelled metadata: ${committed.error}`);
    const pushed = pushFeatureBranch(branch);
    if (!pushed.ok) console.warn(`[runner] failed to push cancelled metadata for ${branch}: ${pushed.error}`);
    return pushed;
  } catch (err) {
    console.warn(`[runner] failed to mark branch ${branch} cancelled: ${err.message}`);
    return { ok: false };
  }
}

function markBranchFailedAfterPromotion(task, branch, baseSha, failure) {
  if (!branch) return { ok: false };
  try {
    const fetched = fetchRemoteBranch(branch);
    if (!fetched.ok) return fetched;
    const checkout = runGit(['checkout', '-f', '-B', branch, `origin/${branch}`], { timeout: 120000 });
    if (checkout.status !== 0) return { ok: false, error: checkout.stderr || checkout.stdout };
    const meta = readTaskMetadata() || buildInitialTaskMetadata(task, branch, baseSha);
    const now = new Date().toISOString();
    meta.branch = branch;
    meta.baseSha = meta.baseSha || baseSha || '';
    meta.status = 'failed';
    meta.updatedAt = now;
    meta.lastFailedAt = now;
    meta.lastErrorType = (failure && failure.errorType) || 'runtime_error';
    meta.lastError = truncate((failure && failure.errorSnippet) || 'Не удалось смержить ветку в main', 800);
    meta.runId = RUN_ID;
    writeTaskMetadata(meta);
    const committed = commitTaskMetadata(`chore: failed openagent task metadata (${meta.requestId || 'unknown'}) [skip ci]`);
    if (!committed.ok) return committed;
    return pushFeatureBranch(branch);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function deleteRemoteBranch(branch) {
  const safe = normalizeResumeBranch(branch);
  if (!safe || safe === MAIN_BRANCH) return { ok: false, error: 'refusing to delete non-feature branch' };
  const res = runGit(['push', 'origin', '--delete', safe], { timeout: 120000 });
  if (res.status === 0) return { ok: true };
  return { ok: false, error: res.stderr || res.stdout || `git push --delete ${safe} failed` };
}

function cleanupWorkspace() {
  try {
    const lockFile = path.join(WORKSPACE, '.git', 'index.lock');
    if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
  } catch (err) {
    console.warn(`[runner] failed to remove git index.lock: ${err.message}`);
  }
  runGit(['reset', '--hard', 'HEAD']);
  runGit(['clean', '-fd']);
}

function parseAbortMarkers(body) {
  const text = String(body || '');
  const markers = [];
  const re = /<!--\s*OPENAGENT_ABORT:([\s\S]*?)-->/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object' && parsed.requestId != null) {
        markers.push({
          requestId: String(parsed.requestId).trim(),
          at: parsed.at != null ? String(parsed.at) : ''
        });
      }
    } catch (err) {
      // Некорректный маркер отмены игнорируем.
    }
  }
  return markers;
}

function makeAbortError(message) {
  const err = new Error(message);
  err.code = 'ABORT_ERR';
  return err;
}

function setOutput(key, value) {
  const line = `${key}=${String(value == null ? '' : value).replace(/[\r\n]+/g, ' ')}\n`;
  if (OUTPUT_FILE) {
    try {
      fs.appendFileSync(OUTPUT_FILE, line, 'utf8');
    } catch (err) {
      console.error(`Failed to write GITHUB_OUTPUT: ${err.message}`);
    }
  }
  console.log(`[output] ${line.trim()}`);
}

function gitAuthHeader() {
  if (!TOKEN) return '';
  const encoded = Buffer.from(`x-access-token:${TOKEN}`, 'utf8').toString('base64');
  return `AUTHORIZATION: basic ${encoded}`;
}

function runGit(args, options = {}) {
  // Credentials are supplied per runner command, never stored in .git/config,
  // so the agent process cannot push directly to main even if it tries.
  let fullArgs = args;
  const auth = gitAuthHeader();
  if (auth && options.auth !== false) {
    fullArgs = ['-c', `http.https://github.com/.extraheader=${auth}`, ...args];
  }
  const result = spawnSync('git', fullArgs, {
    cwd: WORKSPACE,
    encoding: 'utf8',
    timeout: options.timeout || 120000,
    env: options.env || process.env
  });
  return {
    status: result.status == null ? 1 : result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null
  };
}

function getBranch() {
  const res = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = (res.stdout || '').trim();
  if (branch && branch !== 'HEAD') return branch;
  return process.env.GITHUB_REF_NAME || 'main';
}

function setupGit() {
  runGit(['config', 'user.name', 'OpenCode Agent'], { auth: false });
  runGit(['config', 'user.email', 'agent@noreply.github.com'], { auth: false });
  // actions/checkout persists the workflow token in local git config by default.
  // Remove it; runner git commands authenticate via -c for each call only.
  runGit(['config', '--local', '--unset-all', 'http.https://github.com/.extraheader'], { auth: false });
  const remoteUrl = (runGit(['remote', 'get-url', 'origin'], { auth: false }).stdout || '').trim();
  if (/x-access-token|github_pat_|gh[pousr]_/i.test(remoteUrl)) {
    const cleanUrl = remoteUrl.replace(/https:\/\/[^@/]*@/i, 'https://');
    runGit(['remote', 'set-url', 'origin', cleanUrl], { auth: false });
  }
  let branch = (runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { auth: false }).stdout || '').trim();
  if (!branch || branch === 'HEAD') {
    const target = process.env.GITHUB_REF_NAME || 'main';
    runGit(['checkout', '-B', target, `origin/${target}`], { auth: false });
  }
}

function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs || 240000;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let killTimer = null;
    let abortTimer = null;
    let abortBusy = false;

    const child = spawn(command, args, {
      cwd: options.cwd || WORKSPACE,
      env: options.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: Boolean(options.detached)
    });

    const killProcessTree = (signal) => {
      const pid = child.pid;
      if (pid && process.platform !== 'win32') {
        try {
          process.kill(-pid, signal);
          return;
        } catch (e) {}
      }
      try {
        child.kill(signal);
      } catch (e) {}
    };

    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (abortTimer) clearInterval(abortTimer);
      resolve({
        code: code == null ? 1 : code,
        stdout,
        stderr,
        timedOut,
        aborted,
        error: error || null
      });
    };

    const terminate = () => {
      killProcessTree('SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree('SIGKILL');
      }, 5000);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`[runner] command timed out after ${timeoutMs}ms: ${command} ${args.slice(0, 2).join(' ')}`);
      terminate();
    }, timeoutMs);

    if (typeof options.pollAbort === 'function') {
      const pollMs = Math.max(500, Number(options.abortPollMs) || 2500);
      abortTimer = setInterval(async () => {
        if (finished || aborted || abortBusy) return;
        abortBusy = true;
        try {
          const shouldAbort = await options.pollAbort();
          if (shouldAbort && !finished && !aborted) {
            aborted = true;
            console.warn('[runner] user abort detected; terminating process group');
            if (typeof options.onAbort === 'function') {
              try { options.onAbort(); } catch (e) {}
            }
            terminate();
          }
        } catch (err) {
          console.warn(`[runner] abort polling error: ${err.message}`);
        } finally {
          abortBusy = false;
        }
      }, pollMs);
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1, err);
    });
    child.on('close', (code) => {
      finish(code == null ? 1 : code);
    });
  });
}

function appendSystemRules(prompt, mode) {
  if (mode === 'review') {
    // The reviewer must stay read-only: do not append the edit self-improvement scope rules.
    return `${prompt}\n\nРЕЖИМ ПРОВЕРКИ: только чтение. Не изменяй, не создавай и не удаляй файлы проекта, не запускай git commit/push и не обновляй last_reply.json.`;
  }
  let result = prompt;
  if (!result.includes(SYSTEM_SUFFIX)) {
    result += `\n\n${SYSTEM_SUFFIX}`;
  }
  if (mode === 'chat' && !result.includes('Не вноси никаких правок')) {
    result += '\n\nВ режиме чата не изменяй файлы проекта — только обнови last_reply.json.';
  }
  return result;
}

function buildPrompt(task) {
  const mode = task && task.mode === 'chat' ? 'chat' : 'edit';
  const selfImprove = Boolean(task && task.selfImprove) && mode === 'edit';
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  let prompt = String((task && task.prompt) || '').trim();
  if (!prompt && selfImprove) prompt = DAILY_SELF_IMPROVE_FALLBACK;
  if (!prompt) return '';

  if (!prompt.includes('РЕЖИМ РАБОТЫ:')) {
    if (mode === 'chat') {
      const prefix = [
        'РЕЖИМ РАБОТЫ: ЧАТ (ТОЛЬКО ВОПРОСЫ).',
        'Ты только отвечаешь на вопросы пользователя. Запрещено изменять код проекта, конфигурацию, файлы в папке files/ и любые другие файлы репозитория.',
        'Единственное разрешённое действие — записать свой ответ пользователю в файл last_reply.json в корне репозитория.',
        'Формат last_reply.json: {"id": "' + (requestId || '<requestId>') + '", "mode": "chat", "status": "ok", "reply": "текст ответа пользователю"}.',
        requestId ? `Обязательно укажи "id": "${requestId}" в файле last_reply.json.` : '',
        'Не вноси никаких правок в проект.'
      ].filter(Boolean).join('\n');
      prompt = `${prefix}\n\nЗапрос пользователя:\n${prompt}`;
    } else {
      const selfNote = selfImprove ? `\n${SELF_IMPROVE_PREFIX}` : '';
      const prefix = [
        'РЕЖИМ РАБОТЫ: РЕДАКТИРОВАНИЕ.',
        'Ты можешь изменять код и файлы проекта для выполнения задачи пользователя.',
        'После завершения работы обязательно запиши в файл last_reply.json в корне репозитория понятный отчёт на русском языке о том, что сделано.',
        'Формат last_reply.json: {"id": "' + (requestId || '<requestId>') + '", "mode": "edit", "status": "ok", "reply": "краткий отчёт по пунктам", "changed_files": ["изменённый файл"], "note": "что проверить вручную (необязательно)"}.',
        requestId ? `Обязательно укажи "id": "${requestId}" в файле last_reply.json.` : '',
        'В поле reply кратко перечисли конкретные изменения: что добавлено, исправлено или удалено.',
        'Не выполняй git commit, git push, git merge и не переключай ветки — изменения закоммитит, проверит и смержит раннер.'
      ].filter(Boolean).join('\n');
      prompt = `${prefix}${selfNote}\n\nЗапрос пользователя:\n${prompt}`;
    }
  }

  if (selfImprove && !prompt.includes('АВТОНОМНОЕ УЛУЧШЕНИЕ СИСТЕМЫ')) {
    prompt = `${SELF_IMPROVE_PREFIX}\n\n${prompt}`;
  }
  if (selfImprove && !prompt.includes('Не выполняй git commit')) {
    prompt += '\n\nНе выполняй git commit, git push, git merge и не переключай ветки — изменения закоммитит, проверит и смержит раннер.';
  }
  return appendSystemRules(prompt, mode);
}

function readReplyForTask(task) {
  const file = path.join(WORKSPACE, 'last_reply.json');
  if (!fs.existsSync(file)) return { ok: false, reason: 'last_reply.json не создан' };
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, reason: `Не удалось прочитать last_reply.json: ${err.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, reason: `last_reply.json содержит невалидный JSON: ${raw.slice(0, 200)}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'last_reply.json должен быть JSON-объектом' };
  }
  const expectedId = task && task.requestId != null ? String(task.requestId).trim() : '';
  const actualId = parsed.id != null ? String(parsed.id).trim() : '';
  if (expectedId && actualId !== expectedId) {
    return { ok: false, reason: `id в last_reply.json ("${actualId}") не совпадает с requestId ("${expectedId}")` };
  }
  if (!expectedId && !actualId) {
    return { ok: false, reason: 'В last_reply.json отсутствует id' };
  }
  return { ok: true, data: parsed };
}

function removeGitLock() {
  try {
    const lockFile = path.join(WORKSPACE, '.git', 'index.lock');
    if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
  } catch (err) {
    console.warn(`[runner] failed to remove git index.lock: ${err.message}`);
  }
}

function revParse(ref) {
  const res = runGit(['rev-parse', ref]);
  if (res.status !== 0) return '';
  return String(res.stdout || '').trim();
}

function stagedFiles() {
  const raw = runGit(['-c', 'core.quotepath=false', 'diff', '--cached', '--name-only']).stdout || '';
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function changedFilesBetween(baseSha) {
  if (!baseSha) return [];
  const raw = runGit(['-c', 'core.quotepath=false', 'diff', '--name-only', `${baseSha}..HEAD`]).stdout || '';
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function uniqueStrings(values) {
  return Array.from(new Set((values || []).map((value) => String(value || '').trim()).filter(Boolean)));
}

function pushWithRetry(branch, options = {}) {
  let push = runGit(['push', 'origin', branch], { timeout: 120000 });
  if (push.status === 0) return { ok: true };
  if (options.noRebase) {
    return { ok: false, error: push.stderr || push.stdout || 'git push failed' };
  }
  console.warn(`[runner] push failed, trying pull --rebase: ${push.stderr || push.stdout}`);
  const pull = runGit(['pull', '--rebase', 'origin', branch], { timeout: 120000 });
  if (pull.status !== 0) {
    runGit(['rebase', '--abort']);
    return { ok: false, error: pull.stderr || pull.stdout || 'git pull --rebase failed' };
  }
  push = runGit(['push', 'origin', branch], { timeout: 120000 });
  if (push.status === 0) return { ok: true };
  return { ok: false, error: push.stderr || push.stdout || 'git push failed' };
}

function ensureMainFresh() {
  removeGitLock();
  const fetch = runGit(['fetch', 'origin', MAIN_BRANCH], { timeout: 120000 });
  if (fetch.status !== 0) {
    return { ok: false, error: `git fetch origin ${MAIN_BRANCH} failed: ${fetch.stderr || fetch.stdout}` };
  }
  const target = `origin/${MAIN_BRANCH}`;
  const checkout = runGit(['checkout', '-f', '-B', MAIN_BRANCH, target], { timeout: 120000 });
  if (checkout.status !== 0) {
    return { ok: false, error: `git checkout ${MAIN_BRANCH} failed: ${checkout.stderr || checkout.stdout}` };
  }
  runGit(['reset', '--hard', target]);
  runGit(['clean', '-fd']);
  return { ok: true, sha: revParse('HEAD') };
}

function prepareFeatureBranch(task) {
  const resumedBranch = normalizeResumeBranch(task && (task.resumeBranch || task.resume_branch || task.branch));
  if (resumedBranch) {
    const fresh = ensureMainFresh();
    if (!fresh.ok) return fresh;
    // Shallow checkouts may contain only the tip of main. Fetch the existing
    // feature branch and, when possible, deepen history so merge-base/baseSha
    // comparisons remain accurate on a later runner.
    const deepFetch = runGit([
      'fetch', 'origin', '--unshallow',
      `+refs/heads/${MAIN_BRANCH}:refs/remotes/origin/${MAIN_BRANCH}`,
      `+refs/heads/${resumedBranch}:refs/remotes/origin/${resumedBranch}`
    ], { timeout: 180000 });
    if (deepFetch.status !== 0) {
      const fetched = fetchRemoteBranch(resumedBranch);
      if (!fetched.ok) {
        const complete = /complete repository|does not make sense|unshallow/i.test(`${deepFetch.stderr || ''} ${deepFetch.stdout || ''}`);
        if (complete) {
          const retry = fetchRemoteBranch(resumedBranch);
          if (!retry.ok) return retry;
        } else {
          return fetched;
        }
      }
    }
    const checkout = runGit(['checkout', '-f', '-B', resumedBranch, `origin/${resumedBranch}`], { timeout: 120000 });
    if (checkout.status !== 0) {
      return { ok: false, error: `git checkout -B ${resumedBranch} failed: ${checkout.stderr || checkout.stdout}` };
    }
    let metadata = readTaskMetadata();
    let baseSha = metadata && metadata.baseSha ? String(metadata.baseSha) : '';
    if (!ensureCommitAvailable(baseSha)) {
      const mergedBase = runGit(['merge-base', `origin/${MAIN_BRANCH}`, 'HEAD']).stdout.trim();
      baseSha = mergedBase || fresh.sha;
    }
    const now = new Date().toISOString();
    if (!metadata) {
      metadata = buildInitialTaskMetadata(task, resumedBranch, baseSha);
      metadata.attempts = 1;
      metadata.continuations = Math.max(0, Number(task && task.continuationCount) || 0);
      console.log(`[runner] task metadata missing on ${resumedBranch}; recreating it`);
    } else {
      hydrateTaskFromMetadata(task, metadata);
      metadata.attempts = Math.max(0, Number(metadata.attempts) || 0) + 1;
      metadata.status = 'running';
      metadata.runId = RUN_ID;
      metadata.updatedAt = now;
      metadata.lastAttemptAt = now;
      delete metadata.nextRetryAt;
    }
    metadata.branch = resumedBranch;
    metadata.baseSha = baseSha;
    metadata.requestId = task && task.requestId != null ? String(task.requestId).trim() : String(metadata.requestId || '');
    if (task && task.mode === 'chat') metadata.mode = 'chat';
    else metadata.mode = 'edit';
    if (task && task.selfImprove && metadata.mode !== 'chat') metadata.selfImprove = true;
    if (!metadata.maxContinuations && metadata.maxContinuations !== 0) {
      metadata.maxContinuations = DEFAULT_MAX_CONTINUATIONS_VALUE;
    }
    if (!writeTaskMetadata(metadata)) {
      return { ok: false, error: 'Не удалось обновить .openagent/task.json на ветке' };
    }
    const metadataCommit = commitTaskMetadata(`chore: resume openagent task metadata (${metadata.requestId || 'unknown'}) [skip ci]`);
    if (!metadataCommit.ok) return { ok: false, error: `Не удалось закоммитить метаданные задачи: ${metadataCommit.error}` };
    const pushed = pushFeatureBranch(resumedBranch);
    if (!pushed.ok) return { ok: false, error: `Не удалось отправить ветку ${resumedBranch}: ${pushed.error}` };
    task.resumeBranch = resumedBranch;
    task.branch = resumedBranch;
    console.log(`[runner] resuming feature branch: ${resumedBranch} (base ${String(baseSha).slice(0, 12)}, attempt ${metadata.attempts})`);
    return { ok: true, branch: resumedBranch, baseSha, metadata, resumed: true };
  }

  const fresh = ensureMainFresh();
  if (!fresh.ok) return fresh;
  const baseSha = fresh.sha;
  const branch = makeFeatureBranchName(task, RUN_ID, ATTEMPT_NUM);
  const created = runGit(['checkout', '-B', branch], { timeout: 120000 });
  if (created.status !== 0) {
    return { ok: false, error: `git checkout -B ${branch} failed: ${created.stderr || created.stdout}` };
  }
  const metadata = buildInitialTaskMetadata(task, branch, baseSha);
  if (!writeTaskMetadata(metadata)) {
    return { ok: false, error: 'Не удалось записать .openagent/task.json' };
  }
  const metadataCommit = commitTaskMetadata(`chore: openagent task metadata (${metadata.requestId || 'unknown'}) [skip ci]`);
  if (!metadataCommit.ok) return { ok: false, error: `Не удалось закоммитить метаданные задачи: ${metadataCommit.error}` };
  const pushed = pushFeatureBranch(branch);
  if (!pushed.ok) return { ok: false, error: `Не удалось отправить ветку ${branch}: ${pushed.error}` };
  console.log(`[runner] feature branch prepared: ${branch} (base ${baseSha.slice(0, 12)})`);
  return { ok: true, branch, baseSha, metadata, resumed: false };
}

function hasBranchCommits(baseSha) {
  const tip = revParse('HEAD');
  return Boolean(tip && baseSha && tip !== baseSha);
}

function pushFeatureBranch(branch, options = {}) {
  if (!branch || branch === MAIN_BRANCH) return { ok: false, error: 'refusing to push feature branch to main' };
  const args = ['push'];
  if (options.forceWithLease) args.push('--force-with-lease');
  args.push('-u', 'origin', branch);
  let res = runGit(args, { timeout: 120000 });
  if (res.status === 0) return { ok: true };
  if (!options.forceWithLease) {
    const fallback = runGit(['push', '--force-with-lease', '-u', 'origin', branch], { timeout: 120000 });
    if (fallback.status === 0) return { ok: true };
    res = fallback;
  }
  return { ok: false, error: res.stderr || res.stdout || 'git push feature branch failed' };
}

async function writeReportToMain(report, commitMessage) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const fresh = ensureMainFresh();
    if (!fresh.ok) {
      console.error(`[runner] cannot prepare ${MAIN_BRANCH} for report: ${fresh.error}`);
      if (attempt === 1) return false;
      continue;
    }
    try {
      fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (err) {
      console.error(`[runner] failed to write report: ${err.message}`);
      return false;
    }
    runGit(['add', 'last_reply.json']);
    const staged = stagedFiles();
    if (staged.length) {
      const commit = runGit(['commit', '-m', commitMessage], { timeout: 120000 });
      if (commit.status !== 0) {
        console.error(`[runner] report commit failed: ${commit.stderr || commit.stdout}`);
        if (attempt === 1) return false;
        continue;
      }
    }
    const push = runGit(['push', 'origin', `${MAIN_BRANCH}:${MAIN_BRANCH}`], { timeout: 120000 });
    if (push.status === 0) return true;
    console.warn(`[runner] report push failed (attempt ${attempt + 1}): ${push.stderr || push.stdout}`);
    if (attempt === 1) return false;
  }
  return false;
}

async function writeCancellationReport(task, reason, branch) {
  const report = {
    id: task && task.requestId != null ? String(task.requestId) : '',
    mode: task && task.mode === 'chat' ? 'chat' : 'edit',
    status: 'cancelled',
    reply: reason || 'Задача отменена пользователем.',
    changed_files: []
  };
  if (task && task.model) report.model = task.model;
  if (task && task.agent) report.agent = task.agent;
  if (task && task.selfImprove) report.selfImprove = true;
  if (branch || (task && task.branch)) report.branch = String(branch || task.branch);
  report.attemptsUsed = ATTEMPT_NUM;
  report.runId = RUN_ID;
  report.timestamp = new Date().toISOString();
  report.completedAt = report.timestamp;
  return writeReportToMain(report, 'chore: cancelled task [skip ci]');
}

function buildFixPrompt(task, failure, history, round, maxFixes) {
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  return appendSystemRules(buildIterationFixPrompt({
    task,
    failure,
    history,
    requestId,
    round: round != null ? round : undefined,
    maxRounds: maxFixes != null ? maxFixes : undefined,
    scopeRules: SELF_IMPROVE_SCOPE_RULES
  }), 'edit');
}

function buildTaskReport(task, reply, model, agent) {
  const report = { ...(reply || {}) };
  report.id = task && task.requestId != null ? String(task.requestId) : String(report.id || '');
  report.mode = task && task.mode === 'chat' ? 'chat' : 'edit';
  report.status = report.status || 'ok';
  report.reply = typeof report.reply === 'string' && report.reply.trim() ? report.reply : 'Задача выполнена.';
  report.model = model;
  report.agent = agent;
  report.attemptsUsed = ATTEMPT_NUM;
  report.runId = RUN_ID;
  report.completedAt = new Date().toISOString();
  if (task && task.selfImprove) report.selfImprove = true;
  if (task && task.continuation) report.continuation = true;
  if (task && task.source) report.source = task.source;
  if (task && task.modelFallbackFrom && task.modelFallbackFrom !== model) report.modelFallbackFrom = task.modelFallbackFrom;
  if (task && task.agentFallbackFrom && task.agentFallbackFrom !== agent) report.agentFallbackFrom = task.agentFallbackFrom;
  return report;
}

async function invokeImplementation(task, prompt, model, agent, pollAbort, timeoutSec = OPENCODE_TIMEOUT_SEC) {
  try {
    fs.rmSync(path.join(WORKSPACE, 'last_reply.json'), { force: true });
  } catch (e) {}
  const res = await runCommand(
    'opencode',
    ['run', '--model', model, '--agent', agent, prompt],
    {
      timeoutMs: Math.max(10, timeoutSec) * 1000,
      cwd: WORKSPACE,
      // Never give the implementation agent GitHub/Telegram/deploy tokens or admin secrets.
      env: buildAgentEnv(),
      detached: true,
      pollAbort,
      abortPollMs: 2500
    }
  );
  if (res.aborted) return { ok: false, aborted: true };
  const log = `${res.stdout}\n${res.stderr}`;
  if (res.timedOut) {
    return { ok: false, errorType: 'timeout', errorSnippet: truncate(log || `opencode не завершился за ${timeoutSec} с`) };
  }
  if (res.code !== 0) {
    if (isModelUnavailableOutput(log)) {
      return { ok: false, errorType: 'model_unavailable', errorSnippet: truncate(log) };
    }
    if (isRateLimitOutput(log)) {
      return { ok: false, errorType: 'rate_limit', errorSnippet: truncate(log) };
    }
    return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(log || `opencode завершился с кодом ${res.code}`) };
  }
  const replyCheck = readReplyForTask(task);
  if (!replyCheck.ok) {
    if (isModelUnavailableOutput(log)) {
      return { ok: false, errorType: 'model_unavailable', errorSnippet: truncate(`opencode завершился без отчёта; модель недоступна: ${log}`) };
    }
    if (isRateLimitOutput(log)) {
      return { ok: false, errorType: 'rate_limit', errorSnippet: truncate(`opencode завершился без отчёта; в логе признак лимита: ${log}`) };
    }
    return { ok: false, errorType: 'no_reply', errorSnippet: truncate(replyCheck.reason) };
  }
  if (replyCheck.data.status === 'error') {
    return {
      ok: false,
      errorType: 'runtime_error',
      errorSnippet: truncate(replyCheck.data.reply || 'Агент сообщил об ошибке выполнения задачи.')
    };
  }
  return { ok: true, reply: replyCheck.data };
}

async function invokeWithModelFallback(task, prompt, modelCandidates, startModel, agent, pollAbort, timeoutSec) {
  const list = Array.isArray(modelCandidates) && modelCandidates.length
    ? modelCandidates.slice()
    : [startModel];
  let startIndex = list.indexOf(startModel);
  if (startIndex < 0) {
    list.unshift(startModel);
    startIndex = 0;
  }
  let lastResult = null;
  for (let index = startIndex; index < list.length; index += 1) {
    const model = list[index];
    if (index > startIndex) {
      console.warn(`[runner] switching model to ${model} after ${lastResult && lastResult.errorType}`);
    }
    const result = await invokeImplementation(task, prompt, model, agent, pollAbort, timeoutSec);
    lastResult = { ...result, model };
    if (result.ok || result.aborted) return lastResult;
    const canFailover = result.errorType === 'model_unavailable' || result.errorType === 'rate_limit';
    if (!canFailover || index === list.length - 1) return lastResult;
  }
  return lastResult;
}

function prepareRoundCommit(task, reply, branch, baseSha, model, agent) {
  // Stage all work first so untracked files are included in the report.
  runGit(['add', '-A']);
  const pending = stagedFiles();
  const committed = changedFilesBetween(baseSha);
  const plannedFiles = uniqueStrings([...committed, ...pending])
    .filter((file) => file !== 'last_reply.json' && !isInternalTaskFile(file))
    .sort();
  const report = buildTaskReport(task, reply, model, agent);
  report.changed_files = plannedFiles;
  report.branch = branch;
  try {
    fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    return { ok: false, error: `Не удалось записать last_reply.json: ${err.message}` };
  }
  runGit(['add', 'last_reply.json']);
  const staged = stagedFiles();
  if (staged.length) {
    const onlyReply = staged.every((file) => file === 'last_reply.json');
    const commitMessage = onlyReply
      ? `chore: task report (${task.requestId || 'unknown'}) [skip ci]`
      : task.selfImprove
        ? `feat: self-improvement (${task.requestId || 'unknown'})`
        : `feat: AI update (req ${task.requestId || 'unknown'})`;
    const commit = runGit(['commit', '-m', commitMessage], { timeout: 120000 });
    if (commit.status !== 0) {
      return { ok: false, error: `git commit failed: ${commit.stderr || commit.stdout}` };
    }
  }
  const actualFiles = changedFilesBetween(baseSha)
    .filter((file) => file !== 'last_reply.json' && !isInternalTaskFile(file))
    .sort();
  if (actualFiles.length !== plannedFiles.length || actualFiles.some((file, index) => file !== plannedFiles[index])) {
    report.changed_files = actualFiles;
    try {
      fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (e) {}
    runGit(['add', 'last_reply.json']);
    const restaged = stagedFiles();
    if (restaged.length) {
      runGit(['commit', '-m', `chore: update changed files (${task.requestId || 'unknown'}) [skip ci]`], { timeout: 120000 });
    }
  }
  return {
    ok: true,
    reply: report,
    changedFiles: actualFiles,
    codeChanged: actualFiles.length > 0,
    committed: staged.length > 0 || actualFiles.length > 0
  };
}

async function runReviewer(task, model, modelCandidates, reply, baseSha, checks, pollAbort) {
  const agentCheck = validateAgentArg(OPENCODE_REVIEW_AGENT);
  const reviewAgent = agentCheck.ok && agentCheck.value ? agentCheck.value : 'plan';
  const diffStat = runGit(['diff', '--stat', `${baseSha}..HEAD`, '--', '.', ':(exclude).openagent']).stdout || '';
  const diff = runGit(['diff', '--no-ext-diff', '--unified=2', `${baseSha}..HEAD`, '--', '.', ':(exclude).openagent']).stdout || '';
  const log = runGit(['log', '--oneline', `${baseSha}..HEAD`]).stdout || '';
  const taskPrompt = String((task && task.prompt) || '').trim()
    || (task && task.selfImprove ? DAILY_SELF_IMPROVE_FALLBACK : '');
  const prompt = buildReviewPrompt({
    taskPrompt,
    reply,
    diffStat,
    diff,
    log,
    checks,
    baseBranch: MAIN_BRANCH
  });
  const reviewPrompt = appendSystemRules(prompt, 'review');
  const candidates = Array.isArray(modelCandidates) && modelCandidates.length
    ? modelCandidates.slice()
    : [model];
  let startIndex = candidates.indexOf(model);
  if (startIndex < 0) {
    candidates.unshift(model);
    startIndex = 0;
  }
  let lastFailure = null;

  for (let index = startIndex; index < candidates.length; index += 1) {
    const reviewModel = candidates[index];
    if (index > startIndex) {
      console.warn(`[runner] switching reviewer model to ${reviewModel} after ${lastFailure && lastFailure.errorType}`);
    }
    // Ensure the reviewer starts from a clean tree and cannot sneak edits into the merge.
    cleanupWorkspace();
    const headBefore = revParse('HEAD');
    const res = await runCommand(
      'opencode',
      ['run', '--model', reviewModel, '--agent', reviewAgent, reviewPrompt],
      {
        timeoutMs: Math.max(30, REVIEW_TIMEOUT_SEC) * 1000,
        cwd: WORKSPACE,
        env: buildAgentEnv(),
        detached: true,
        pollAbort,
        abortPollMs: 2500
      }
    );
    if (res.aborted) return { aborted: true };
    const output = `${res.stdout}\n${res.stderr}`;
    if (res.timedOut) {
      return {
        ok: false,
        aborted: false,
        infraFailure: true,
        errorType: 'timeout',
        model: reviewModel,
        errorSnippet: truncate(`Независимая проверка не завершилась за ${REVIEW_TIMEOUT_SEC} с: ${output}`)
      };
    }
    if (res.code !== 0) {
      const unavailable = isModelUnavailableOutput(output);
      const rateLimited = isRateLimitOutput(output);
      lastFailure = {
        ok: false,
        aborted: false,
        infraFailure: true,
        errorType: unavailable ? 'model_unavailable' : rateLimited ? 'rate_limit' : 'runtime_error',
        model: reviewModel,
        errorSnippet: truncate(`Проверяющий завершился с кодом ${res.code}: ${output}`)
      };
      if ((unavailable || rateLimited) && index < candidates.length - 1) continue;
      return lastFailure;
    }
    const dirty = (runGit(['status', '--porcelain']).stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !/(?:^|\/)__pycache__\/|\.pyc$/i.test(line))
      .join('\n');
    const headAfter = revParse('HEAD');
    if (dirty || headAfter !== headBefore) {
      cleanupWorkspace();
      return {
        ok: false,
        aborted: false,
        skipped: false,
        parsed: false,
        model: reviewModel,
        detail: 'Проверяющий изменил файлы во время read-only проверки',
        errorSnippet: truncate(`Проверяющий нарушил режим только чтения и изменил репозиторий: ${dirty || `${headBefore || '?'} -> ${headAfter || '?'}`}`)
      };
    }
    const verdict = parseReviewVerdict(output);
    if (!verdict.parsed && (isModelUnavailableOutput(output) || isRateLimitOutput(output))) {
      const unavailable = isModelUnavailableOutput(output);
      lastFailure = {
        ok: false,
        aborted: false,
        infraFailure: true,
        errorType: unavailable ? 'model_unavailable' : 'rate_limit',
        model: reviewModel,
        errorSnippet: truncate(`Проверяющий не вернул вердикт из-за недоступности модели/лимита: ${output}`)
      };
      if (index < candidates.length - 1) continue;
      return lastFailure;
    }
    return {
      ok: verdict.pass,
      aborted: false,
      skipped: false,
      parsed: verdict.parsed,
      model: reviewModel,
      detail: verdict.detail,
      errorSnippet: verdict.pass ? '' : truncate(`Независимая проверка не пройдена: ${verdict.detail}`)
    };
  }
  return lastFailure || {
    ok: false,
    aborted: false,
    infraFailure: true,
    errorType: 'runtime_error',
    model,
    errorSnippet: 'Независимая проверка недоступна'
  };
}

function writeVerifiedReport(task, reply, branch, baseSha, model, agent, checks, review, history) {
  const report = buildTaskReport(task, reply, model, agent);
  report.changed_files = changedFilesBetween(baseSha)
    .filter((file) => file !== 'last_reply.json' && !isInternalTaskFile(file))
    .sort();
  report.branch = branch;
  const rounds = Array.isArray(history) ? history.length : 0;
  report.verification = {
    status: 'passed',
    summary: checks && checks.summary ? checks.summary : 'Все проверки пройдены',
    rounds,
    fixRoundsUsed: Math.max(0, rounds - 1),
    iterations: Array.isArray(history)
      ? history.slice(-10).map((item) => ({
          round: item.round,
          stage: item.stage,
          status: item.status,
          model: item.model || '',
          checks: item.checksSummary || '',
          review: item.reviewDetail ? truncate(item.reviewDetail, 300) : ''
        }))
      : [],
    checks: checks && Array.isArray(checks.checks)
      ? checks.checks.map((check) => ({ name: check.name, ok: Boolean(check.ok), durationMs: check.durationMs || 0 }))
      : [],
    reviewer: review && !review.skipped
      ? { verdict: review.ok ? 'PASS' : 'FAIL', detail: truncate(review.detail || (review.ok ? 'PASS' : 'FAIL'), 600), model: review.model || '' }
      : { verdict: 'skipped', detail: 'SELF_IMPROVE_REVIEW=0' }
  };
  try {
    fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    return { ok: false, error: `Не удалось записать итоговый отчёт: ${err.message}` };
  }
  runGit(['add', 'last_reply.json']);
  if (stagedFiles().length) {
    const commit = runGit(['commit', '-m', `chore: verification report (${task.requestId || 'unknown'}) [skip ci]`], { timeout: 120000 });
    if (commit.status !== 0 && stagedFiles().length) {
      return { ok: false, error: `Не удалось закоммитить отчёт проверки: ${commit.stderr || commit.stdout}` };
    }
  }
  return { ok: true, report };
}

function promoteBranchToMain(branch, task, baseSha) {
  const requestId = task && task.requestId != null ? String(task.requestId) : 'unknown';
  runGit(['fetch', 'origin', MAIN_BRANCH], { timeout: 120000 });
  let remoteMain = revParse(`origin/${MAIN_BRANCH}`);
  if (!remoteMain) return { ok: false, errorType: 'runtime_error', errorSnippet: 'Не удалось определить origin/main' };

  if (remoteMain !== baseSha) {
    console.log(`[runner] main advanced (${baseSha.slice(0, 10)} -> ${remoteMain.slice(0, 10)}), rebasing ${branch}`);
    const rebase = runGit(['rebase', `origin/${MAIN_BRANCH}`], { timeout: 120000 });
    if (rebase.status !== 0) {
      runGit(['rebase', '--abort']);
      return {
        ok: false,
        errorType: 'runtime_error',
        errorSnippet: truncate(`Не удалось перебазировать ветку на свежий main: ${rebase.stderr || rebase.stdout}`)
      };
    }
    const rechecks = runProjectVerification({ cwd: WORKSPACE, base: remoteMain, env: buildAgentEnv() });
    if (!rechecks.ok) {
      pushFeatureBranch(branch, { forceWithLease: true });
      return {
        ok: false,
        errorType: 'verification_failed',
        errorSnippet: truncate(`После rebase на новый main проверки не пройдены: ${rechecks.errors.join('; ') || rechecks.summary}`)
      };
    }
    const repush = pushFeatureBranch(branch, { forceWithLease: true });
    if (!repush.ok) {
      return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(`Не удалось обновить ветку после rebase: ${repush.error}`) };
    }
    remoteMain = revParse(`origin/${MAIN_BRANCH}`);
  }

  const mergeMessage = task && task.selfImprove
    ? `merge: self-improvement (${requestId})`
    : `merge: AI task (${requestId})`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    runGit(['fetch', 'origin', MAIN_BRANCH], { timeout: 120000 });
    const latestMain = revParse(`origin/${MAIN_BRANCH}`);
    if (!latestMain) return { ok: false, errorType: 'runtime_error', errorSnippet: 'Не удалось определить origin/main перед merge' };
    runGit(['checkout', '-f', '-B', MAIN_BRANCH, `origin/${MAIN_BRANCH}`], { timeout: 120000 });
    runGit(['reset', '--hard', `origin/${MAIN_BRANCH}`]);
    runGit(['clean', '-fd']);
    const merge = runGit(['merge', '--no-ff', '--no-commit', branch], { timeout: 120000 });
    if (merge.status !== 0) {
      runGit(['merge', '--abort']);
      return {
        ok: false,
        errorType: 'runtime_error',
        errorSnippet: truncate(`git merge ${branch} в ${MAIN_BRANCH} не удался: ${merge.stderr || merge.stdout}`)
      };
    }
    // Internal task metadata must never leak into main. Remove it from the
    // prepared merge commit; the feature branch keeps its copy until cleanup.
    try {
      fs.rmSync(taskMetadataFsPath(), { force: true });
      const metaDir = path.join(WORKSPACE, TASK_METADATA_DIR);
      if (fs.existsSync(metaDir) && fs.readdirSync(metaDir).length === 0) fs.rmdirSync(metaDir);
    } catch (err) {
      console.warn(`[runner] failed to remove task metadata before merge commit: ${err.message}`);
    }
    runGit(['add', '-A']);
    const mergeCommit = runGit(['commit', '-m', mergeMessage], { timeout: 120000 });
    if (mergeCommit.status !== 0) {
      runGit(['merge', '--abort']);
      return {
        ok: false,
        errorType: 'runtime_error',
        errorSnippet: truncate(`Не удалось создать merge-коммит: ${mergeCommit.stderr || mergeCommit.stdout}`)
      };
    }
    const postChecks = runProjectVerification({ cwd: WORKSPACE, base: latestMain, env: buildAgentEnv() });
    if (!postChecks.ok) {
      runGit(['reset', '--hard', latestMain]);
      runGit(['clean', '-fd']);
      return {
        ok: false,
        errorType: 'verification_failed',
        errorSnippet: truncate(`Проверки после merge в main не пройдены: ${postChecks.errors.join('; ') || postChecks.summary}`)
      };
    }
    const push = runGit(['push', 'origin', `${MAIN_BRANCH}:${MAIN_BRANCH}`], { timeout: 120000 });
    if (push.status === 0) {
      return { ok: true, merged: true, branch, mainSha: revParse('HEAD') };
    }
    console.warn(`[runner] push main failed (attempt ${attempt + 1}): ${push.stderr || push.stdout}`);
  }
  return { ok: false, errorType: 'runtime_error', errorSnippet: 'Не удалось отправить merge-коммит в main после двух попыток' };
}

async function executeChatTask(task, model, agent, modelCandidates) {
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  const fresh = ensureMainFresh();
  if (!fresh.ok) return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(fresh.error) };
  const finalPrompt = buildPrompt(task);
  if (!finalPrompt) return { ok: false, errorType: 'runtime_error', errorSnippet: 'Пустой промпт задачи' };

  let abortSeen = false;
  const issueNumber = cachedQueueIssue ? cachedQueueIssue.number : null;
  const pollAbort = async () => {
    if (abortSeen) return true;
    if (!issueNumber || !requestId) return false;
    const marker = await findAbortForRequest(issueNumber, requestId);
    if (marker) {
      abortSeen = true;
      console.warn(`[runner] abort marker received for ${requestId}`);
      return true;
    }
    return false;
  };

  const result = await invokeWithModelFallback(
    task,
    finalPrompt,
    modelCandidates,
    model,
    agent,
    issueNumber && requestId ? pollAbort : null,
    OPENCODE_TIMEOUT_SEC
  );
  const usedModel = result && result.model ? result.model : model;
  if (usedModel !== model) task.model = usedModel;
  if (result.aborted || abortSeen) {
    await writeCancellationReport(task, 'Задача отменена пользователем.');
    return { ok: false, cancelled: true, userAborted: true, errorType: 'user_aborted', errorSnippet: 'Задача отменена пользователем.' };
  }
  if (!result.ok) {
    cleanupWorkspace();
    return result;
  }

  const report = buildTaskReport(task, result.reply, usedModel, agent);
  report.status = result.reply.status || 'ok';
  report.changed_files = [];
  try {
    fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    cleanupWorkspace();
    return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(`Не удалось записать last_reply.json: ${err.message}`) };
  }
  runGit(['add', '-A']);
  const staged = stagedFiles();
  const unexpected = staged.filter((file) => file !== 'last_reply.json');
  if (unexpected.length) {
    cleanupWorkspace();
    return {
      ok: false,
      errorType: 'runtime_error',
      errorSnippet: truncate(`В режиме чата запрещено изменять файлы проекта: ${unexpected.join(', ')}`)
    };
  }
  if (staged.length) {
    const commit = runGit(['commit', '-m', 'chore: chat reply [skip ci]'], { timeout: 120000 });
    if (commit.status !== 0) {
      cleanupWorkspace();
      return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(`git commit failed: ${commit.stderr || commit.stdout}`) };
    }
    const pushed = pushWithRetry(MAIN_BRANCH);
    if (!pushed.ok) {
      return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(`git push failed: ${pushed.error}`) };
    }
  } else {
    console.log('[runner] chat report unchanged; skipping commit');
  }
  return { ok: true };
}

async function executeEditTask(task, model, agent, modelCandidates) {
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  const prepared = prepareFeatureBranch(task);
  if (!prepared.ok) return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(prepared.error) };
  const branch = prepared.branch;
  const baseSha = prepared.baseSha;
  const initialModel = model;
  let currentModel = model;
  const candidates = Array.isArray(modelCandidates) && modelCandidates.length
    ? modelCandidates.slice()
    : [model];
  if (!candidates.includes(currentModel)) candidates.unshift(currentModel);
  console.log(`[runner] executing edit task ${requestId} (selfImprove=${Boolean(task.selfImprove)}, model=${model}, agent=${agent}, maxFixes=${SELF_IMPROVE_MAX_FIXES}) on branch ${branch}`);

  const issueNumber = cachedQueueIssue ? cachedQueueIssue.number : null;
  let abortSeen = false;
  const pollAbort = async () => {
    if (abortSeen) return true;
    if (!issueNumber || !requestId) return false;
    const marker = await findAbortForRequest(issueNumber, requestId);
    if (marker) {
      abortSeen = true;
      console.warn(`[runner] abort marker received for ${requestId}`);
      return true;
    }
    return false;
  };
  const onAbort = async () => {
    await markCancelledBranch(task, branch);
    await writeCancellationReport(task, 'Задача отменена пользователем.', branch);
    return {
      ok: false,
      cancelled: true,
      userAborted: true,
      errorType: 'user_aborted',
      errorSnippet: 'Задача отменена пользователем.'
    };
  };

  const failCurrentTask = async (failure) => {
    let pushedBranch = branch;
    // Preserve even uncommitted failed work on the feature branch.
    const dirty = (runGit(['status', '--porcelain']).stdout || '').trim();
    if (dirty) {
      runGit(['add', '-A']);
      if (stagedFiles().length) {
        const wip = runGit(
          ['commit', '-m', `wip: preserve failed attempt (${requestId || 'unknown'}) [skip ci]`],
          { timeout: 120000 }
        );
        if (wip.status !== 0) console.warn(`[runner] failed to commit WIP on ${branch}: ${wip.stderr || wip.stdout}`);
      }
    }
    const now = new Date().toISOString();
    const metadata = readTaskMetadata() || buildInitialTaskMetadata(task, branch, baseSha);
    metadata.branch = branch;
    metadata.baseSha = metadata.baseSha || baseSha;
    metadata.requestId = metadata.requestId || requestId;
    metadata.mode = task && task.mode === 'chat' ? 'chat' : 'edit';
    metadata.selfImprove = Boolean(task && task.selfImprove && metadata.mode !== 'chat');
    metadata.prompt = String((task && task.prompt) || metadata.prompt || '');
    if (task && task.model) metadata.model = task.model;
    if (currentModel) metadata.model = currentModel;
    if (agent) metadata.agent = agent;
    if (task && task.source) metadata.source = task.source;
    metadata.status = 'failed';
    metadata.updatedAt = now;
    metadata.lastFailedAt = now;
    metadata.lastErrorType = failure && failure.errorType ? failure.errorType : 'runtime_error';
    metadata.lastError = truncate(failure && failure.errorSnippet ? failure.errorSnippet : 'неизвестная ошибка', 800);
    metadata.runId = RUN_ID;
    if (writeTaskMetadata(metadata)) {
      const committed = commitTaskMetadata(`chore: mark openagent task failed (${metadata.requestId || 'unknown'}) [skip ci]`);
      if (!committed.ok) console.warn(`[runner] failed to commit failed metadata: ${committed.error}`);
    }
    if (hasBranchCommits(baseSha)) {
      const saved = pushFeatureBranch(branch);
      if (!saved.ok) {
        console.warn(`[runner] failed to preserve failed branch ${branch}: ${saved.error}`);
        pushedBranch = '';
      }
    }
    cleanupWorkspace();
    return {
      ok: false,
      ...failure,
      ...(pushedBranch ? { branch: pushedBranch } : {})
    };
  };

  const maxFixes = SELF_IMPROVE_MAX_FIXES;
  let lastReply = null;
  let lastChecks = null;
  let lastFailure = null;
  let verified = false;
  let reviewResult = null;
  const history = [];

  for (let round = 0; round <= maxFixes; round += 1) {
    const prompt = round === 0 ? buildPrompt(task) : buildFixPrompt(task, lastFailure, history, round, maxFixes);
    if (!prompt) return failCurrentTask({ errorType: 'runtime_error', errorSnippet: 'Пустой промпт задачи' });

    const impl = await invokeWithModelFallback(
      task,
      prompt,
      candidates,
      currentModel,
      agent,
      issueNumber && requestId ? pollAbort : null,
      OPENCODE_TIMEOUT_SEC
    );
    if (impl.model && impl.model !== currentModel && impl.ok) {
      if (!task.modelFallbackFrom) task.modelFallbackFrom = initialModel;
      currentModel = impl.model;
      task.model = currentModel;
    }
    if (impl.aborted || abortSeen) return onAbort();
    if (!impl.ok) {
      return failCurrentTask({
        errorType: impl.errorType || 'runtime_error',
        errorSnippet: impl.errorSnippet || 'Ошибка выполнения OpenCode'
      });
    }
    lastReply = impl.reply;

    const committed = prepareRoundCommit(task, lastReply, branch, baseSha, currentModel, agent);
    if (!committed.ok) {
      return failCurrentTask({ errorType: 'runtime_error', errorSnippet: truncate(committed.error) });
    }
    lastReply = committed.reply;

    if (task.selfImprove && !committed.codeChanged) {
      lastFailure = {
        errorType: 'verification_failed',
        stage: 'no_changes',
        errorSnippet: 'Агент не внёс изменений в проект: для самоулучшения нужны реальные правки и тесты.'
      };
      history.push({
        round: round + 1,
        stage: 'development',
        status: 'no_changes',
        model: currentModel,
        changedFiles: committed.changedFiles,
        failure: lastFailure.errorSnippet
      });
      lastChecks = null;
      console.warn(`[runner] round ${round + 1}/${maxFixes + 1} made no code changes`);
      if (round < maxFixes) continue;
      break;
    }

    const checks = runProjectVerification({ cwd: WORKSPACE, base: baseSha, env: buildAgentEnv() });
    lastChecks = checks;
    if (!checks.ok) {
      lastFailure = {
        errorType: 'verification_failed',
        stage: 'tests',
        errorSnippet: truncate(checks.summary + (checks.errors.length ? `: ${checks.errors.join('; ')}` : ''), 1800)
      };
      history.push({
        round: round + 1,
        stage: 'testing',
        status: 'checks_failed',
        model: currentModel,
        changedFiles: committed.changedFiles,
        checksSummary: checks.summary,
        failure: lastFailure.errorSnippet
      });
      console.warn(`[runner] round ${round + 1}/${maxFixes + 1} checks failed: ${lastFailure.errorSnippet}`);
      if (round < maxFixes) continue;
      break;
    }

    let review = { ok: true, skipped: true, detail: 'SELF_IMPROVE_REVIEW=0' };
    if (SELF_IMPROVE_REVIEW) {
      review = await runReviewer(task, currentModel, candidates, lastReply, baseSha, checks, issueNumber && requestId ? pollAbort : null);
      if (review.aborted || abortSeen) return onAbort();
      if (review.infraFailure) {
        return failCurrentTask({
          errorType: review.errorType || 'runtime_error',
          errorSnippet: review.errorSnippet || 'Независимая проверка недоступна'
        });
      }
      if (!review.ok) {
        lastFailure = {
          errorType: 'verification_failed',
          stage: 'review',
          errorSnippet: review.errorSnippet || 'Независимая проверка не пройдена'
        };
        reviewResult = review;
        history.push({
          round: round + 1,
          stage: 'review',
          status: 'review_failed',
          model: currentModel,
          changedFiles: committed.changedFiles,
          checksSummary: checks.summary,
          reviewDetail: review.detail || '',
          failure: lastFailure.errorSnippet
        });
        console.warn(`[runner] round ${round + 1}/${maxFixes + 1} reviewer failed: ${lastFailure.errorSnippet}`);
        if (round < maxFixes) continue;
        break;
      }
      reviewResult = review;
    }

    history.push({
      round: round + 1,
      stage: 'testing',
      status: 'passed',
      model: currentModel,
      changedFiles: committed.changedFiles,
      checksSummary: checks.summary,
      reviewDetail: review && !review.skipped ? (review.detail || 'PASS') : 'ревью отключено'
    });
    verified = true;
    reviewResult = review;
    break;
  }

  if (!verified) {
    const failure = lastFailure || { errorType: 'verification_failed', stage: 'tests', errorSnippet: 'Проверка не пройдена' };
    failure.roundsUsed = history.length;
    if (lastChecks && !lastChecks.ok) failure.checks = lastChecks;
    return failCurrentTask(failure);
  }

  const verifiedReport = writeVerifiedReport(task, lastReply, branch, baseSha, currentModel, agent, lastChecks, reviewResult, history);
  if (!verifiedReport.ok) {
    return failCurrentTask({ errorType: 'runtime_error', errorSnippet: truncate(verifiedReport.error) });
  }
  const pushed = pushFeatureBranch(branch);
  if (!pushed.ok) {
    return failCurrentTask({ errorType: 'runtime_error', errorSnippet: truncate(`Не удалось сохранить ветку ${branch}: ${pushed.error}`) });
  }
  const promoted = promoteBranchToMain(branch, task, baseSha);
  if (!promoted.ok) {
    markBranchFailedAfterPromotion(task, branch, baseSha, promoted);
    cleanupWorkspace();
    return {
      ok: false,
      branch,
      errorType: promoted.errorType || 'runtime_error',
      errorSnippet: promoted.errorSnippet || 'Не удалось смержить зелёную ветку в main'
    };
  }
  const removed = deleteRemoteBranch(branch);
  if (!removed.ok) console.warn(`[runner] merged branch ${branch} left on remote: ${removed.error}`);
  console.log(`[runner] green branch ${branch} merged into ${MAIN_BRANCH} (${String(promoted.mainSha || '').slice(0, 12)})`);
  return {
    ok: true,
    branch,
    merged: true,
    mainSha: promoted.mainSha || '',
    verification: verifiedReport.report.verification
  };
}

async function executeTask(task) {
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  const resolved = resolveTaskModelAgent(task);
  if (!resolved.ok) {
    return { ok: false, errorType: 'runtime_error', errorSnippet: resolved.error };
  }
  const model = resolved.model;
  const agent = resolved.agent;
  const modelCandidates = Array.isArray(resolved.fallbackModels) && resolved.fallbackModels.length
    ? resolved.fallbackModels
    : [model];
  task.model = model;
  task.agent = agent;
  if (resolved.modelFallbackFrom) task.modelFallbackFrom = resolved.modelFallbackFrom;
  if (resolved.agentFallbackFrom) task.agentFallbackFrom = resolved.agentFallbackFrom;

  const issueNumber = cachedQueueIssue ? cachedQueueIssue.number : null;
  if (issueNumber && requestId) {
    const pendingAbort = await findAbortForRequest(issueNumber, requestId);
    if (pendingAbort) {
      console.log(`[runner] task ${requestId} already aborted before start`);
      await writeCancellationReport(task, 'Задача отменена пользователем до запуска.');
      return { ok: false, cancelled: true, userAborted: true, errorType: 'user_aborted', errorSnippet: 'Задача отменена пользователем до запуска.' };
    }
  }

  if (task.mode === 'chat') {
    console.log(`[runner] executing chat task ${requestId} (model=${model}, agent=${agent}) on ${MAIN_BRANCH}`);
    return executeChatTask(task, model, agent, modelCandidates);
  }
  return executeEditTask(task, model, agent, modelCandidates);
}

function getConfiguredProvidersEnv() {
  const configured = new Set();
  for (const [provider, keys] of Object.entries(PROVIDER_ENV_KEYS)) {
    for (const key of keys) {
      if (process.env[key] != null && String(process.env[key]).trim() !== '') {
        configured.add(provider);
        break;
      }
    }
  }
  return Array.from(configured);
}

function parseModelLines(output) {
  const lines = sanitizeAnsi(output).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const seen = new Set();
  const models = [];
  for (const line of lines) {
    const id = line.split(/\s+/)[0].trim();
    if (!id.includes('/')) continue;
    if (id.length < 2 || id.length > 120 || id.startsWith('-') || !MODEL_RE.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const slash = id.indexOf('/');
    const provider = id.slice(0, slash);
    const name = id.slice(slash + 1) || id;
    models.push({
      id,
      provider,
      name,
      isFree: /(?:^|[-_./])free(?:$|[-_./])/i.test(id),
      providerConfigured: false
    });
  }
  return models;
}

function parseAgentsOutput(output) {
  const clean = sanitizeAnsi(output).trim();
  if (!clean) return [];
  let parsed = null;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    const start = clean.indexOf('[');
    const end = clean.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try { parsed = JSON.parse(clean.slice(start, end + 1)); } catch (e2) {}
    }
  }
  if (!Array.isArray(parsed)) return [];
  const agents = [];
  const seen = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    if (item.hidden === true) continue;
    const id = sanitizeAnsi(item.id != null ? item.id : '').trim();
    if (!id || id.length > 64 || id.startsWith('-') || !AGENT_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const name = sanitizeAnsi(item.name != null ? item.name : id).trim() || id;
    const description = sanitizeAnsi(item.description != null ? item.description : '').trim();
    agents.push({ id, name, description });
  }
  return agents;
}

function readExistingCatalog() {
  try {
    if (!fs.existsSync(CATALOG_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.models) ? parsed : null;
  } catch (err) {
    return null;
  }
}

async function executeSyncModels(task) {
  const existing = readExistingCatalog();
  const errors = [];
  const forceUpgrade = Boolean(task && task.forceUpgrade);
  const syncId = task && (task.syncId || task.requestId) ? String(task.syncId || task.requestId) : `sync-${Date.now()}`;

  if (forceUpgrade) {
    console.log('[runner] syncing models: forcing opencode upgrade');
    const upgrade = await runCommand('opencode', ['upgrade'], { timeoutMs: 180000, cwd: WORKSPACE, env: buildAgentEnv() });
    if (upgrade.code !== 0) {
      errors.push(`opencode upgrade завершился с кодом ${upgrade.code}`);
    }
  }

  const versionRes = await runCommand('opencode', ['--version'], { timeoutMs: 30000, cwd: WORKSPACE, env: buildAgentEnv() });
  let cliVersion = '';
  if (versionRes.code === 0) {
    const rawVersion = sanitizeAnsi(versionRes.stdout || versionRes.stderr).trim().split(/\r?\n/)[0] || '';
    const match = rawVersion.match(/v?(\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?)/);
    cliVersion = match ? match[1] : rawVersion.slice(0, 40);
  } else {
    errors.push(`opencode --version завершился с кодом ${versionRes.code}`);
  }

  const modelsRes = await runCommand('opencode', ['models', '--log-level', 'none'], { timeoutMs: 120000, cwd: WORKSPACE, env: buildAgentEnv() });
  let models = [];
  if (modelsRes.code === 0) {
    models = parseModelLines(modelsRes.stdout || '');
  } else {
    errors.push(`opencode models завершился с кодом ${modelsRes.code}`);
  }

  const agentsRes = await runCommand('opencode', ['debug', 'agents'], { timeoutMs: 60000, cwd: WORKSPACE, env: buildAgentEnv() });
  let agents = [];
  if (agentsRes.code === 0) {
    agents = parseAgentsOutput(agentsRes.stdout || '');
  } else {
    errors.push(`opencode debug agents завершился с кодом ${agentsRes.code}`);
  }

  const configuredProviders = getConfiguredProvidersEnv();
  const configuredSet = new Set(configuredProviders);
  models = models.map((model) => Object.assign({}, model, {
    providerConfigured: configuredSet.has(model.provider)
  }));

  if (!models.length) {
    errors.push('opencode models вернул 0 моделей' + (existing && existing.models && existing.models.length ? '; сохранён предыдущий каталог' : ''));
  }

  if (!agents.length && existing && Array.isArray(existing.agents) && existing.agents.length) {
    agents = existing.agents;
  }

  const resolvedDefaults = resolveTaskModelAgent({ model: '', agent: '' });
  const defaultModelCheck = validateModelArg(existing && existing.defaultModel ? existing.defaultModel : (resolvedDefaults.ok ? resolvedDefaults.model : OPENCODE_MODEL));
  const defaultAgentCheck = validateAgentArg(existing && existing.defaultAgent ? existing.defaultAgent : (resolvedDefaults.ok ? resolvedDefaults.agent : OPENCODE_AGENT));
  const defaultModel = defaultModelCheck.ok && defaultModelCheck.value ? defaultModelCheck.value : OPENCODE_MODEL;
  const defaultAgent = defaultAgentCheck.ok && defaultAgentCheck.value ? defaultAgentCheck.value : 'build';
  const lastSyncError = errors.length ? truncate(errors.join('; '), 500) : null;

  let catalog;
  if (!models.length && existing && Array.isArray(existing.models) && existing.models.length) {
    catalog = {
      ...existing,
      version: existing.version || 1,
      syncId,
      updatedAt: new Date().toISOString(),
      cliVersion: cliVersion || existing.cliVersion || '',
      defaultModel,
      defaultAgent,
      lastSyncError
    };
  } else {
    catalog = {
      version: 1,
      syncId,
      updatedAt: new Date().toISOString(),
      cliVersion,
      defaultModel,
      defaultAgent,
      configuredProviders,
      models,
      agents,
      lastSyncError
    };
  }

  cleanupWorkspace();
  try {
    const tmpPath = `${CATALOG_PATH}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, CATALOG_PATH);
  } catch (err) {
    return {
      ok: false,
      errorType: 'runtime_error',
      errorSnippet: truncate(`Не удалось записать opencode_catalog.json: ${err.message}`)
    };
  }

  currentSyncStatus = {
    status: lastSyncError ? 'error' : 'ok',
    syncId,
    updatedAt: catalog.updatedAt,
    cliVersion: catalog.cliVersion || '',
    modelCount: Array.isArray(catalog.models) ? catalog.models.length : 0,
    error: lastSyncError
  };

  const branch = getBranch();
  runGit(['add', 'opencode_catalog.json']);
  const staged = runGit(['diff', '--cached', '--name-only']).stdout
    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (staged.includes('opencode_catalog.json')) {
    const commit = runGit(['commit', '-m', 'chore: sync opencode catalog [skip ci]'], { timeout: 120000 });
    if (commit.status !== 0) {
      console.warn(`[runner] catalog commit skipped: ${commit.stderr || commit.stdout}`);
    } else {
      const pushed = pushWithRetry(branch);
      if (!pushed.ok) {
        console.error(`[runner] failed to push catalog: ${pushed.error}`);
      }
    }
  } else {
    console.log('[runner] catalog unchanged; skipping commit');
  }

  console.log(`[runner] model catalog synced: ${catalog.models.length} models, ${catalog.agents.length} agents, error=${lastSyncError || 'none'}`);
  return { ok: true, sync: true, syncStatus: currentSyncStatus };
}

async function gh(pathname, options = {}) {
  const url = pathname.startsWith('http') ? pathname : `${API_BASE}${pathname}`;
  return fetch(url, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${TOKEN}`,
      'User-Agent': 'OpenAgent-Runner',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.headers || {})
    }
  });
}

async function findAbortForRequest(issueNumber, requestId) {
  if (!issueNumber || !requestId || !TOKEN || !REPO_FULL) return null;
  try {
    const res = await gh(
      `/repos/${REPO_FULL}/issues/${issueNumber}/comments?per_page=100&sort=created&direction=desc`
    );
    if (!res.ok) return null;
    const comments = await res.json();
    const list = Array.isArray(comments) ? comments : [];
    const wanted = String(requestId).trim();
    for (const comment of list) {
      if (!comment) continue;
      const markers = parseAbortMarkers(comment.body);
      for (const marker of markers) {
        if (marker.requestId === wanted) return marker;
      }
    }
  } catch (err) {
    console.warn(`[runner] abort marker check error: ${err.message}`);
  }
  return null;
}

function buildIssueBody(state) {
  const marker = `<!-- OPENAGENT_STATE:${JSON.stringify(state)} -->`;
  return `Служебный issue для тёплой сессии OpenAgent. Не закрывайте его вручную.\n\n${marker}\n`;
}

function parseIssueState(body) {
  const match = String(body || '').match(/<!--\s*OPENAGENT_STATE:([\s\S]*?)-->/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1].trim());
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

function makeState(stateName, extra = {}) {
  const state = {
    state: stateName,
    runId: RUN_ID,
    attempt: ATTEMPT_NUM,
    warmUntil: null,
    activeRequestId: null,
    lastCommentId,
    ...extra,
    updatedAt: new Date().toISOString()
  };
  if (currentSyncStatus && state.syncStatus === undefined) state.syncStatus = currentSyncStatus;
  return state;
}

async function getQueueIssue() {
  if (!issuesAvailable || !TOKEN || !REPO_FULL) return null;
  if (cachedQueueIssue) return cachedQueueIssue;
  try {
    const listRes = await gh(`/repos/${REPO_FULL}/issues?state=open&labels=${encodeURIComponent(QUEUE_LABEL)}&per_page=50`);
    if (listRes.status === 403 || listRes.status === 404) {
      console.warn(`[runner] issues API unavailable (${listRes.status}); warm session disabled`);
      issuesAvailable = false;
      return null;
    }
    if (!listRes.ok) {
      console.warn(`[runner] failed to list queue issues (${listRes.status})`);
      return null;
    }
    const issues = await listRes.json();
    const list = Array.isArray(issues) ? issues : [];
    let issue = list.find((item) => item && !item.pull_request && String(item.title || '').trim() === QUEUE_TITLE);
    if (!issue) {
      issue = list.find((item) => item && !item.pull_request && String(item.title || '').includes('OpenAgent Runtime Queue'));
    }
    if (issue) {
      cachedQueueIssue = issue;
      return issue;
    }

    // Create label first (409/422 means it already exists — ignore).
    try {
      await gh(`/repos/${REPO_FULL}/labels`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: QUEUE_LABEL,
          color: 'e88b7b',
          description: 'OpenAgent warm runner queue'
        })
      });
    } catch (e) {}

    const createRes = await gh(`/repos/${REPO_FULL}/issues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: QUEUE_TITLE,
        labels: [QUEUE_LABEL],
        body: buildIssueBody(makeState('idle'))
      })
    });
    if (createRes.status === 403 || createRes.status === 404) {
      console.warn(`[runner] cannot create queue issue (${createRes.status}); warm session disabled`);
      issuesAvailable = false;
      return null;
    }
    if (!createRes.ok) {
      console.warn(`[runner] failed to create queue issue (${createRes.status})`);
      return null;
    }
    issue = await createRes.json();
    cachedQueueIssue = issue;
    return issue;
  } catch (err) {
    console.warn(`[runner] getQueueIssue error: ${err.message}`);
    return null;
  }
}

async function getLatestCommentId(issueNumber) {
  try {
    const res = await gh(`/repos/${REPO_FULL}/issues/${issueNumber}/comments?per_page=1&sort=created&direction=desc`);
    if (!res.ok) {
      console.warn(`[runner] failed to read latest queue comment (${res.status})`);
      return null;
    }
    const list = await res.json();
    if (!Array.isArray(list) || !list.length) return 0;
    const value = Number(list[0].id);
    return Number.isFinite(value) ? value : null;
  } catch (err) {
    console.warn(`[runner] getLatestCommentId error: ${err.message}`);
    return null;
  }
}

async function readQueueState() {
  const issue = await getQueueIssue();
  if (!issue) return null;
  return { issue, state: parseIssueState(issue.body) };
}

async function updateQueueIssue(issue, state) {
  if (!issuesAvailable || !issue) return false;
  try {
    const body = buildIssueBody(state);
    const res = await gh(`/repos/${REPO_FULL}/issues/${issue.number}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body })
    });
    if (res.status === 403 || res.status === 404) {
      console.warn(`[runner] cannot update queue issue (${res.status}); warm session disabled`);
      issuesAvailable = false;
      return false;
    }
    if (!res.ok) {
      console.warn(`[runner] failed to update queue issue (${res.status})`);
      return false;
    }
    const updated = await res.json();
    issue.body = updated && updated.body ? updated.body : body;
    cachedQueueIssue = issue;
    return true;
  } catch (err) {
    console.warn(`[runner] updateQueueIssue error: ${err.message}`);
    return false;
  }
}

async function setQueueIdle() {
  if (!cachedQueueIssue) return false;
  return updateQueueIssue(cachedQueueIssue, makeState('idle', { warmUntil: null, activeRequestId: null }));
}

async function addReaction(commentId, content) {
  try {
    const res = await gh(`/repos/${REPO_FULL}/issues/comments/${commentId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content })
    });
    if (!res.ok) console.warn(`[runner] reaction ${content} failed (${res.status})`);
  } catch (err) {
    console.warn(`[runner] reaction error: ${err.message}`);
  }
}

async function warmLoop(issue) {
  if (!issuesAvailable || !issue) return { action: 'skipped' };

  let warmUntil = Date.now() + Math.max(0, WARM_TTL_SEC) * 1000;

  const started = await updateQueueIssue(issue, makeState('warm', {
    warmUntil: new Date(warmUntil).toISOString(),
    activeRequestId: null
  }));
  if (!started) return { action: 'skipped' };

  while (true) {
    if (Date.now() >= warmUntil) {
      await setQueueIdle();
      return { action: 'timeout' };
    }

    try {
      const commentsRes = await gh(
        `/repos/${REPO_FULL}/issues/${issue.number}/comments?per_page=100&sort=created&direction=desc`
      );
      if (commentsRes.status === 403 || commentsRes.status === 404) {
        issuesAvailable = false;
        return { action: 'skipped' };
      }
      if (commentsRes.ok) {
        const comments = await commentsRes.json();
        const list = Array.isArray(comments) ? comments.slice().reverse() : [];
        for (const comment of list) {
          if (!comment) continue;
          const commentId = Number(comment.id) || 0;
          if (!commentId || commentId <= lastCommentId) continue;
          lastCommentId = commentId;
          const body = String(comment.body || '');

          if (body.includes('<!-- OPENAGENT_SLEEP -->')) {
            await setQueueIdle();
            return { action: 'sleep' };
          }

          if (parseAbortMarkers(body).length) {
            // Маркер мягкой отмены не является задачей; раннер опрашивает его отдельно.
            continue;
          }

          const syncMatch = body.match(/<!--\s*OPENAGENT_SYNC_MODELS:([\s\S]*?)-->/);
          if (syncMatch) {
            let syncPayload = null;
            try {
              syncPayload = JSON.parse(syncMatch[1]);
            } catch (e) {
              console.warn('[runner] invalid sync_models JSON, skipping');
              continue;
            }
            if (!syncPayload || typeof syncPayload !== 'object') continue;
            const syncId = syncPayload.syncId || syncPayload.requestId || `sync-${Date.now()}`;
            const syncKey = `sync:${syncId}`;
            if (processedRequests.has(syncKey)) continue;
            processedRequests.add(syncKey);
            await addReaction(comment.id, 'eyes');
            const busyOk = await updateQueueIssue(issue, makeState('busy', {
              activeRequestId: syncKey,
              warmUntil: new Date(Date.now() + BUSY_HOLD_MS).toISOString()
            }));
            if (!busyOk) break;

            const syncTask = {
              mode: 'sync_models',
              requestId: syncPayload.requestId || syncId,
              syncId,
              forceUpgrade: Boolean(syncPayload.forceUpgrade)
            };
            const syncResult = await executeSyncModels(syncTask);
            if (!syncResult.ok) {
              currentSyncStatus = {
                status: 'error',
                syncId,
                updatedAt: new Date().toISOString(),
                cliVersion: '',
                modelCount: 0,
                error: syncResult.errorSnippet || 'Не удалось синхронизировать каталог'
              };
            }
            await addReaction(comment.id, syncResult.ok && (!currentSyncStatus || currentSyncStatus.status !== 'error') ? '+1' : '-1');
            warmUntil = Date.now() + Math.max(0, WARM_TTL_SEC) * 1000;
            const renewedSync = await updateQueueIssue(issue, makeState('warm', {
              warmUntil: new Date(warmUntil).toISOString(),
              activeRequestId: null
            }));
            if (!renewedSync) return { action: 'skipped' };
            continue;
          }

          const taskMatch = body.match(/<!--\s*OPENAGENT_TASK:([\s\S]*?)-->/);
          if (!taskMatch) continue;

          let newTask = null;
          try {
            newTask = JSON.parse(taskMatch[1]);
          } catch (e) {
            console.warn('[runner] invalid warm task JSON, skipping');
            continue;
          }
          if (!newTask || typeof newTask !== 'object' || Array.isArray(newTask)) continue;
          newTask = normalizeTaskPayload(newTask);
          if (!newTask) continue;
          const taskKey = newTask.requestId != null ? String(newTask.requestId) : '';
          if (taskKey && processedRequests.has(taskKey)) continue;

          await addReaction(comment.id, 'eyes');
          if (taskKey) processedRequests.add(taskKey);
          const busyOk = await updateQueueIssue(issue, makeState('busy', {
            activeRequestId: taskKey || null,
            warmUntil: new Date(Date.now() + BUSY_HOLD_MS).toISOString()
          }));
          if (!busyOk) break;

          console.log(`[runner] warm task received: ${taskKey}`);
          const result = await executeTask(newTask);
          if (result.cancelled || result.userAborted) {
            await addReaction(comment.id, '+1');
            warmUntil = Date.now() + Math.max(0, WARM_TTL_SEC) * 1000;
            const renewedAfterCancel = await updateQueueIssue(issue, makeState('warm', {
              warmUntil: new Date(warmUntil).toISOString(),
              activeRequestId: null
            }));
            if (!renewedAfterCancel) return { action: 'skipped' };
            continue;
          }
          if (!result.ok) {
            return { action: 'task_failed', task: newTask, result };
          }

          await addReaction(comment.id, '+1');
          warmUntil = Date.now() + Math.max(0, WARM_TTL_SEC) * 1000;
          const renewed = await updateQueueIssue(issue, makeState('warm', {
            warmUntil: new Date(warmUntil).toISOString(),
            activeRequestId: null
          }));
          if (!renewed) return { action: 'skipped' };
        }
      }
    } catch (err) {
      console.warn(`[runner] warm poll error: ${err.message}`);
    }

    const remaining = warmUntil - Date.now();
    if (remaining <= 0) continue;
    await sleep(Math.min(4000, remaining));
  }
}

function normalizeTaskPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rawMode = String(parsed.mode == null ? '' : parsed.mode).trim().toLowerCase();
  const askedSelfImprove = parsed.selfImprove === true
    || String(parsed.selfImprove || '').toLowerCase() === 'true'
    || ['self-improve', 'self_improve', 'selfimprove', 'selfimprovement', 'system-change', 'system_change'].includes(rawMode);
  if (rawMode === 'chat') {
    parsed.mode = 'chat';
    parsed.selfImprove = false;
  } else if (rawMode === 'sync_models') {
    parsed.mode = 'sync_models';
    parsed.selfImprove = false;
  } else {
    parsed.mode = 'edit';
    parsed.selfImprove = askedSelfImprove;
  }
  if (parsed.prompt == null) parsed.prompt = '';
  parsed.prompt = String(parsed.prompt);
  if (!parsed.dispatchedAt) parsed.dispatchedAt = new Date().toISOString();
  if (parsed.model != null) parsed.model = String(parsed.model).trim();
  if (parsed.agent != null) parsed.agent = String(parsed.agent).trim();
  if (parsed.forceUpgrade != null) parsed.forceUpgrade = Boolean(parsed.forceUpgrade);
  if (parsed.syncId != null) parsed.syncId = String(parsed.syncId).trim();
  if (parsed.source != null) parsed.source = String(parsed.source).trim().slice(0, 80);
  const resumeBranch = normalizeResumeBranch(parsed.resumeBranch || parsed.resume_branch);
  if (resumeBranch) {
    parsed.resumeBranch = resumeBranch;
    parsed.branch = resumeBranch;
  } else {
    delete parsed.resumeBranch;
    delete parsed.resume_branch;
  }
  if (parsed.continuation != null) parsed.continuation = Boolean(parsed.continuation);
  if (parsed.continuationId != null) parsed.continuationId = String(parsed.continuationId).trim().slice(0, 120);
  if (parsed.mode === 'sync_models') {
    if (!parsed.syncId) parsed.syncId = parsed.requestId != null ? String(parsed.requestId) : `sync-${Date.now()}`;
  } else if (!parsed.prompt.trim() && !parsed.selfImprove) {
    return null;
  }
  return parsed;
}

function decodeInitialPayload() {
  if (!INITIAL_PAYLOAD_B64) return null;
  try {
    const json = Buffer.from(INITIAL_PAYLOAD_B64, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!parsed.requestId) parsed.requestId = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return normalizeTaskPayload(parsed);
  } catch (err) {
    console.error(`[runner] failed to decode INITIAL_PAYLOAD_B64: ${err.message}`);
    return null;
  }
}

async function writeFinalFailureReport(task, failure) {
  const errorType = failure && failure.errorType ? failure.errorType : 'runtime_error';
  const reason = truncate(failure && failure.errorSnippet ? failure.errorSnippet : 'неизвестная ошибка', 300);
  const resolved = resolveTaskModelAgent(task);
  const report = {
    id: task && task.requestId != null ? String(task.requestId) : '',
    mode: task && task.mode === 'chat' ? 'chat' : 'edit',
    status: 'error',
    errorType,
    attemptsUsed: ATTEMPT_NUM,
    runId: RUN_ID,
    timestamp: new Date().toISOString(),
    reply: `Не удалось выполнить задачу после ${MAX_ATTEMPTS} попыток на разных раннерах. Причина: ${errorType}: ${reason}`,
    changed_files: []
  };
  if (resolved.ok) {
    report.model = resolved.model;
    report.agent = resolved.agent;
  } else if (task && task.model) {
    report.model = String(task.model);
  }
  if (task && task.agent) report.agent = String(task.agent);
  if (task && task.selfImprove) report.selfImprove = true;
  if (failure && failure.branch) report.branch = String(failure.branch);
  else if (task && task.branch) report.branch = String(task.branch);

  cleanupWorkspace();
  const written = await writeReportToMain(report, 'chore: agent failure report [skip ci]');
  if (!written) {
    console.error('[runner] failed to push final failure report to main');
  }
  return report;
}

async function main() {
  setupGit();
  const task = decodeInitialPayload();
  if (!task || (task.mode !== 'sync_models' && !task.prompt.trim() && !task.selfImprove)) {
    console.error('[runner] no valid payload provided');
    setOutput('result', 'failed');
    return 1;
  }

  const queue = await readQueueState();
  if (queue && queue.issue) {
    const prevState = queue.state;
    if (prevState && prevState.syncStatus && typeof prevState.syncStatus === 'object') {
      currentSyncStatus = prevState.syncStatus;
    }
    if (prevState && String(prevState.runId) === String(RUN_ID) && prevState.lastCommentId != null && Number.isFinite(Number(prevState.lastCommentId))) {
      lastCommentId = Number(prevState.lastCommentId);
    } else {
      const latestCommentId = await getLatestCommentId(queue.issue.number);
      if (latestCommentId == null) {
        console.warn('[runner] cannot determine queue baseline; warm session disabled');
        issuesAvailable = false;
      } else {
        lastCommentId = latestCommentId;
      }
    }
    const activeKey = task.mode === 'sync_models'
      ? `sync:${task.syncId || task.requestId}`
      : String(task.requestId);
    await updateQueueIssue(queue.issue, makeState('busy', {
      activeRequestId: activeKey,
      warmUntil: new Date(Date.now() + BUSY_HOLD_MS).toISOString()
    }));
  }

  if (task.mode === 'sync_models') {
    const syncResult = await executeSyncModels(task);
    if (!syncResult.ok) {
      currentSyncStatus = {
        status: 'error',
        syncId: task.syncId || task.requestId,
        updatedAt: new Date().toISOString(),
        cliVersion: '',
        modelCount: 0,
        error: syncResult.errorSnippet || 'Не удалось синхронизировать каталог'
      };
    }
    if (queue && queue.issue && issuesAvailable) {
      const warm = await warmLoop(queue.issue);
      if (warm && warm.action === 'task_failed') {
        await setQueueIdle();
        const warmFailure = warm.result || { errorType: 'runtime_error', errorSnippet: 'Ошибка задачи в тёплой сессии' };
        if (ATTEMPT_NUM < MAX_ATTEMPTS) {
          const payloadB64 = Buffer.from(JSON.stringify(warm.task), 'utf8').toString('base64');
          setOutput('result', 'retry');
          setOutput('retry_payload_b64', payloadB64);
          setOutput('last_error', `${warmFailure.errorType}: ${warmFailure.errorSnippet}`.slice(0, 300));
          console.log(`[runner] attempt ${ATTEMPT_NUM}/${MAX_ATTEMPTS} failed (${warmFailure.errorType}); scheduling retry`);
          await sleep(6000);
          return 0;
        }
        await writeFinalFailureReport(warm.task, warmFailure);
        setOutput('result', 'failed');
        return 1;
      }
    } else {
      await setQueueIdle();
    }
    if (syncResult.ok) {
      setOutput('result', 'success');
      return 0;
    }
    setOutput('result', 'failed');
    return 1;
  }

  const result = await executeTask(task);
  let failedTask = task;
  let failure = result;

  if (result.ok || result.cancelled || result.userAborted) {
    if (result.cancelled || result.userAborted) {
      setOutput('result', 'cancelled');
    }
    const warm = await warmLoop(queue && queue.issue);
    if (warm && warm.action === 'task_failed') {
      if (result.cancelled || result.userAborted) {
        // Отмена исходной задачи не должна превращаться в ретрай; тёплая сессия остаётся живой,
        // а следующая задача обрабатывается по обычным правилам.
        failedTask = warm.task;
        failure = warm.result;
      } else {
        failedTask = warm.task;
        failure = warm.result;
      }
    } else {
      if (warm && warm.action !== 'skipped' && warm.action !== 'sleep' && warm.action !== 'timeout') {
        console.warn(`[runner] warm loop ended with unexpected action: ${warm.action}`);
      }
      if (result.cancelled || result.userAborted) {
        setOutput('result', 'cancelled');
        return 0;
      }
      setOutput('result', 'success');
      return 0;
    }
  }

  await setQueueIdle();

  const failedBranch = normalizeResumeBranch(
    (failure && failure.branch)
    || (failedTask && (failedTask.resumeBranch || failedTask.branch))
    || task.resumeBranch
  );
  if (failedBranch) {
    failedTask = { ...failedTask, resumeBranch: failedBranch, branch: failedBranch };
  }

  if (ATTEMPT_NUM < MAX_ATTEMPTS) {
    const payloadB64 = Buffer.from(JSON.stringify(failedTask), 'utf8').toString('base64');
    setOutput('result', 'retry');
    setOutput('retry_payload_b64', payloadB64);
    setOutput('last_error', `${failure.errorType}: ${failure.errorSnippet}`.slice(0, 300));
    console.log(`[runner] attempt ${ATTEMPT_NUM}/${MAX_ATTEMPTS} failed (${failure.errorType}); scheduling retry`);
    await sleep(6000);
    return 0;
  }

  console.error(`[runner] all ${MAX_ATTEMPTS} attempts failed (${failure.errorType})`);
  await writeFinalFailureReport(failedTask, failure);
  setOutput('result', 'failed');
  return 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`[runner] fatal error: ${err && err.stack ? err.stack : err}`);
    setOutput('result', 'failed');
    process.exitCode = 1;
  });
