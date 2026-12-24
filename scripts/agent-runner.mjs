import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO_FULL = process.env.GITHUB_REPOSITORY || '';
const RUN_ID = Number(process.env.GITHUB_RUN_ID || 0);
const ATTEMPT_NUM = Number(process.env.ATTEMPT_NUM || 1);
const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS || 3);
const INITIAL_PAYLOAD_B64 = process.env.INITIAL_PAYLOAD_B64 || '';
const WARM_TTL_SEC = Number(process.env.WARM_TTL_SEC || 300);
const OPENCODE_TIMEOUT_SEC = Number(process.env.OPENCODE_TIMEOUT_SEC || 240);
const BUSY_HOLD_MS = Math.max(600000, (OPENCODE_TIMEOUT_SEC + 180) * 1000);
const OPENCODE_MODEL = process.env.OPENCODE_MODEL || 'opencode/deepseek-v4.1-flash-free';
const OPENCODE_AGENT = process.env.OPENCODE_AGENT || 'build';
const OUTPUT_FILE = process.env.GITHUB_OUTPUT || '';
const WORKSPACE = process.cwd();
const CATALOG_PATH = path.join(WORKSPACE, 'opencode_catalog.json');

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

const PROTECTED_SUFFIX = [
  'Ограничение для облачного запуска: не изменяй и не удаляй папку functions/, файл .github/workflows/ai-agent.yml,',
  'файл scripts/agent-runner.mjs, файл opencode.json, файл opencode_catalog.json и блок чат-виджета (#ai-chat) в index.html.',
  'Не трогай эти пути даже косвенно (не переименовывай, не перемещай, не меняй их через другие файлы).'
].join(' ');
const SYSTEM_SUFFIX = process.env.AGENT_SYSTEM_SUFFIX || PROTECTED_SUFFIX;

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

function resolveTaskModelAgent(task) {
  const modelCheck = validateModelArg(task && task.model ? task.model : OPENCODE_MODEL);
  if (!modelCheck.ok) {
    return { ok: false, error: `Некорректная модель: ${truncate(modelCheck.value, 80)}` };
  }
  const agentCheck = validateAgentArg(task && task.agent ? task.agent : OPENCODE_AGENT);
  if (!agentCheck.ok) {
    return { ok: false, error: `Некорректный агент: ${truncate(agentCheck.value, 80)}` };
  }
  return {
    ok: true,
    model: modelCheck.value || OPENCODE_MODEL,
    agent: agentCheck.value || OPENCODE_AGENT || 'build'
  };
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

function runGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: WORKSPACE,
    encoding: 'utf8',
    timeout: options.timeout || 120000,
    env: process.env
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
  runGit(['config', 'user.name', 'OpenCode Agent']);
  runGit(['config', 'user.email', 'agent@noreply.github.com']);
  let branch = (runGit(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim();
  if (!branch || branch === 'HEAD') {
    const target = process.env.GITHUB_REF_NAME || 'main';
    runGit(['checkout', '-B', target, `origin/${target}`]);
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
      env: process.env,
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

function buildPrompt(task) {
  const mode = task && task.mode === 'chat' ? 'chat' : 'edit';
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  let prompt = String((task && task.prompt) || '').trim();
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
      const prefix = [
        'РЕЖИМ РАБОТЫ: РЕДАКТИРОВАНИЕ.',
        'Ты можешь изменять код и файлы проекта для выполнения задачи пользователя.',
        'После завершения работы обязательно запиши в файл last_reply.json в корне репозитория понятный отчёт на русском языке о том, что сделано.',
        'Формат last_reply.json: {"id": "' + (requestId || '<requestId>') + '", "mode": "edit", "status": "ok", "reply": "краткий отчёт по пунктам", "changed_files": ["изменённый файл"], "note": "что проверить вручную (необязательно)"}.',
        requestId ? `Обязательно укажи "id": "${requestId}" в файле last_reply.json.` : '',
        'В поле reply кратко перечисли конкретные изменения: что добавлено, исправлено или удалено.'
      ].filter(Boolean).join('\n');
      prompt = `${prefix}\n\nЗапрос пользователя:\n${prompt}`;
    }
  }

  if (!prompt.includes(SYSTEM_SUFFIX)) {
    prompt += `\n\n${SYSTEM_SUFFIX}`;
  }
  if (mode === 'chat' && !prompt.includes('Не вноси никаких правок')) {
    prompt += '\n\nВ режиме чата не изменяй файлы проекта — только обнови last_reply.json.';
  }
  return prompt;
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

function pushWithRetry(branch) {
  let push = runGit(['push', 'origin', branch], { timeout: 120000 });
  if (push.status === 0) return { ok: true };
  console.warn(`[runner] push failed, trying pull --rebase: ${push.stderr || push.stdout}`);
  runGit(['pull', '--rebase', 'origin', branch], { timeout: 120000 });
  push = runGit(['push', 'origin', branch], { timeout: 120000 });
  if (push.status === 0) return { ok: true };
  return { ok: false, error: push.stderr || push.stdout || 'git push failed' };
}

async function writeCancellationReport(task, reason) {
  const report = {
    id: task && task.requestId != null ? String(task.requestId) : '',
    mode: task && task.mode === 'chat' ? 'chat' : 'edit',
    status: 'cancelled',
    reply: reason || 'Задача отменена пользователем.',
    changed_files: []
  };
  if (task && task.model) report.model = task.model;
  if (task && task.agent) report.agent = task.agent;
  report.attemptsUsed = ATTEMPT_NUM;
  report.runId = RUN_ID;
  report.timestamp = new Date().toISOString();
  report.completedAt = report.timestamp;

  cleanupWorkspace();
  try {
    fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`[runner] failed to write cancellation report: ${err.message}`);
    return false;
  }

  const branch = getBranch();
  runGit(['add', 'last_reply.json']);
  const commit = runGit(['commit', '-m', 'chore: cancelled task [skip ci]'], { timeout: 120000 });
  if (commit.status !== 0) {
    console.warn(`[runner] cancellation report commit skipped: ${commit.stderr || commit.stdout}`);
  }
  const pushed = pushWithRetry(branch);
  if (!pushed.ok) {
    console.error(`[runner] failed to push cancellation report: ${pushed.error}`);
    return false;
  }
  return true;
}

async function executeTask(task) {
  const branch = getBranch();
  const requestId = task && task.requestId != null ? String(task.requestId).trim() : '';
  const resolved = resolveTaskModelAgent(task);
  if (!resolved.ok) {
    return { ok: false, errorType: 'runtime_error', errorSnippet: resolved.error };
  }
  const model = resolved.model;
  const agent = resolved.agent;
  task.model = model;
  task.agent = agent;

  console.log(`[runner] executing task ${requestId} (mode=${task.mode}, model=${model}, agent=${agent}) on branch ${branch}`);

  const issueNumber = cachedQueueIssue ? cachedQueueIssue.number : null;
  if (issueNumber && requestId) {
    const pendingAbort = await findAbortForRequest(issueNumber, requestId);
    if (pendingAbort) {
      console.log(`[runner] task ${requestId} already aborted before start`);
      await writeCancellationReport(task, 'Задача отменена пользователем до запуска.');
      return { ok: false, cancelled: true, userAborted: true, errorType: 'user_aborted', errorSnippet: 'Задача отменена пользователем до запуска.' };
    }
  }

  const pull = runGit(['pull', '--rebase', 'origin', branch], { timeout: 120000 });
  if (pull.status !== 0) {
    runGit(['rebase', '--abort']);
    return {
      ok: false,
      errorType: 'runtime_error',
      errorSnippet: truncate(`git pull --rebase failed: ${pull.stderr || pull.stdout}`)
    };
  }

  const finalPrompt = buildPrompt(task);
  if (!finalPrompt) {
    return { ok: false, errorType: 'runtime_error', errorSnippet: 'Пустой промпт задачи' };
  }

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

  const res = await runCommand(
    'opencode',
    ['run', '--model', model, '--agent', agent, finalPrompt],
    {
      timeoutMs: Math.max(10, OPENCODE_TIMEOUT_SEC) * 1000,
      cwd: WORKSPACE,
      detached: true,
      pollAbort: issueNumber && requestId ? pollAbort : null,
      abortPollMs: 2500
    }
  );

  if (res.aborted || abortSeen) {
    console.log(`[runner] task ${requestId} was interrupted by user abort`);
    await writeCancellationReport(task, 'Задача отменена пользователем.');
    return {
      ok: false,
      cancelled: true,
      userAborted: true,
      errorType: 'user_aborted',
      errorSnippet: 'Задача отменена пользователем.'
    };
  }

  const log = `${res.stdout}\n${res.stderr}`;
  const rateLimitPattern = /Free usage limit reached|Too Many Requests|rate limit|quota|\b429\b/i;
  let failure = null;

  if (res.timedOut) {
    failure = { errorType: 'timeout', errorSnippet: truncate(log || `opencode не завершился за ${OPENCODE_TIMEOUT_SEC} с`) };
  } else if (res.code !== 0) {
    if (rateLimitPattern.test(log)) {
      failure = { errorType: 'rate_limit', errorSnippet: truncate(log) };
    } else {
      failure = { errorType: 'runtime_error', errorSnippet: truncate(log || `opencode завершился с кодом ${res.code}`) };
    }
  } else {
    const replyCheck = readReplyForTask(task);
    if (!replyCheck.ok) {
      failure = rateLimitPattern.test(log)
        ? { errorType: 'rate_limit', errorSnippet: truncate(`opencode завершился без отчёта; в логе признак лимита: ${log}`) }
        : { errorType: 'no_reply', errorSnippet: truncate(replyCheck.reason) };
    } else {
      const reply = replyCheck.data;
      reply.status = reply.status || 'ok';
      reply.model = model;
      reply.agent = agent;
      reply.attemptsUsed = ATTEMPT_NUM;
      reply.runId = RUN_ID;
      reply.completedAt = new Date().toISOString();
      try {
        fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(reply, null, 2)}\n`, 'utf8');
      } catch (err) {
        failure = { errorType: 'runtime_error', errorSnippet: truncate(`Не удалось записать last_reply.json: ${err.message}`) };
      }
    }
  }

  if (failure) {
    cleanupWorkspace();
    return { ok: false, ...failure };
  }

  runGit(['add', '-A']);
  const stagedRaw = runGit(['diff', '--cached', '--name-only']).stdout;
  const staged = stagedRaw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  if (staged.length) {
    const onlyReply = staged.length === 1 && staged[0] === 'last_reply.json';
    const message = onlyReply
      ? 'chore: chat reply [skip ci]'
      : `feat: AI update (req ${task.requestId || 'unknown'})`;
    const commit = runGit(['commit', '-m', message], { timeout: 120000 });
    if (commit.status !== 0) {
      cleanupWorkspace();
      return {
        ok: false,
        errorType: 'runtime_error',
        errorSnippet: truncate(`git commit failed: ${commit.stderr || commit.stdout}`)
      };
    }
    const pushed = pushWithRetry(branch);
    if (!pushed.ok) {
      return { ok: false, errorType: 'runtime_error', errorSnippet: truncate(`git push failed: ${pushed.error}`) };
    }
  } else {
    console.log('[runner] no staged changes after task; skipping commit');
  }

  return { ok: true };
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
    const upgrade = await runCommand('opencode', ['upgrade'], { timeoutMs: 180000, cwd: WORKSPACE });
    if (upgrade.code !== 0) {
      errors.push(`opencode upgrade завершился с кодом ${upgrade.code}`);
    }
  }

  const versionRes = await runCommand('opencode', ['--version'], { timeoutMs: 30000, cwd: WORKSPACE });
  let cliVersion = '';
  if (versionRes.code === 0) {
    const rawVersion = sanitizeAnsi(versionRes.stdout || versionRes.stderr).trim().split(/\r?\n/)[0] || '';
    const match = rawVersion.match(/v?(\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?)/);
    cliVersion = match ? match[1] : rawVersion.slice(0, 40);
  } else {
    errors.push(`opencode --version завершился с кодом ${versionRes.code}`);
  }

  const modelsRes = await runCommand('opencode', ['models', '--log-level', 'none'], { timeoutMs: 120000, cwd: WORKSPACE });
  let models = [];
  if (modelsRes.code === 0) {
    models = parseModelLines(modelsRes.stdout || '');
  } else {
    errors.push(`opencode models завершился с кодом ${modelsRes.code}`);
  }

  const agentsRes = await runCommand('opencode', ['debug', 'agents'], { timeoutMs: 60000, cwd: WORKSPACE });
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
          if (!newTask || typeof newTask !== 'object' || !newTask.prompt) continue;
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

function decodeInitialPayload() {
  if (!INITIAL_PAYLOAD_B64) return null;
  try {
    const json = Buffer.from(INITIAL_PAYLOAD_B64, 'base64').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') return null;
    if (!parsed.requestId) parsed.requestId = `manual-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (parsed.mode !== 'chat' && parsed.mode !== 'edit' && parsed.mode !== 'sync_models') parsed.mode = 'edit';
    if (!parsed.dispatchedAt) parsed.dispatchedAt = new Date().toISOString();
    if (parsed.model != null) parsed.model = String(parsed.model).trim();
    if (parsed.agent != null) parsed.agent = String(parsed.agent).trim();
    if (parsed.forceUpgrade != null) parsed.forceUpgrade = Boolean(parsed.forceUpgrade);
    if (parsed.syncId != null) parsed.syncId = String(parsed.syncId).trim();
    if (parsed.mode === 'sync_models') {
      if (!parsed.syncId) parsed.syncId = parsed.requestId;
    } else if (!parsed.prompt) {
      return null;
    }
    return parsed;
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

  cleanupWorkspace();

  try {
    fs.writeFileSync(path.join(WORKSPACE, 'last_reply.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`[runner] failed to write failure report: ${err.message}`);
    return;
  }

  const branch = getBranch();
  runGit(['add', 'last_reply.json']);
  const commit = runGit(['commit', '-m', 'chore: agent failure report [skip ci]'], { timeout: 120000 });
  if (commit.status !== 0) {
    console.warn(`[runner] failure report commit skipped: ${commit.stderr || commit.stdout}`);
  }
  const pushed = pushWithRetry(branch);
  if (!pushed.ok) {
    console.error(`[runner] failed to push failure report: ${pushed.error}`);
  }
}

async function main() {
  setupGit();
  const task = decodeInitialPayload();
  if (!task || (task.mode !== 'sync_models' && !task.prompt)) {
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
