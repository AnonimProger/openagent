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
const OUTPUT_FILE = process.env.GITHUB_OUTPUT || '';
const WORKSPACE = process.cwd();

const API_BASE = 'https://api.github.com';
const QUEUE_TITLE = '[OpenAgent Runtime Queue]';
const QUEUE_LABEL = 'openagent-queue';

const PROTECTED_SUFFIX = [
  'Ограничение для облачного запуска: не изменяй и не удаляй папку functions/, файл .github/workflows/ai-agent.yml,',
  'файл scripts/agent-runner.mjs, файл opencode.json и блок чат-виджета (#ai-chat) в index.html.',
  'Не трогай эти пути даже косвенно (не переименовывай, не перемещай, не меняй их через другие файлы).'
].join(' ');
const SYSTEM_SUFFIX = process.env.AGENT_SYSTEM_SUFFIX || PROTECTED_SUFFIX;

let cachedQueueIssue = null;
let issuesAvailable = true;
let lastCommentId = 0;
const processedRequests = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max = 400) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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
    let finished = false;
    let killTimer = null;

    const child = spawn(command, args, {
      cwd: options.cwd || WORKSPACE,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    const finish = (code, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code: code == null ? 1 : code, stdout, stderr, timedOut, error: error || null });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      console.error(`[runner] command timed out after ${timeoutMs}ms: ${command} ${args.slice(0, 2).join(' ')}`);
      try {
        child.kill('SIGTERM');
      } catch (e) {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch (e) {}
      }, 5000);
    }, timeoutMs);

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

async function executeTask(task) {
  const branch = getBranch();
  console.log(`[runner] executing task ${task.requestId} (mode=${task.mode}) on branch ${branch}`);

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

  const res = await runCommand('opencode', ['run', '-m', OPENCODE_MODEL, finalPrompt], {
    timeoutMs: Math.max(10, OPENCODE_TIMEOUT_SEC) * 1000,
    cwd: WORKSPACE
  });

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
    runGit(['reset', '--hard', 'HEAD']);
    runGit(['clean', '-fd']);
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
      runGit(['reset', '--hard', 'HEAD']);
      runGit(['clean', '-fd']);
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
  return {
    state: stateName,
    runId: RUN_ID,
    attempt: ATTEMPT_NUM,
    warmUntil: null,
    activeRequestId: null,
    lastCommentId,
    ...extra,
    updatedAt: new Date().toISOString()
  };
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
    if (parsed.mode !== 'chat' && parsed.mode !== 'edit') parsed.mode = 'edit';
    if (!parsed.dispatchedAt) parsed.dispatchedAt = new Date().toISOString();
    return parsed;
  } catch (err) {
    console.error(`[runner] failed to decode INITIAL_PAYLOAD_B64: ${err.message}`);
    return null;
  }
}

async function writeFinalFailureReport(task, failure) {
  const errorType = failure && failure.errorType ? failure.errorType : 'runtime_error';
  const reason = truncate(failure && failure.errorSnippet ? failure.errorSnippet : 'неизвестная ошибка', 300);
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

  runGit(['reset', '--hard', 'HEAD']);
  runGit(['clean', '-fd']);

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
  if (!task || !task.prompt) {
    console.error('[runner] no valid payload provided');
    setOutput('result', 'failed');
    return 1;
  }

  const queue = await readQueueState();
  if (queue && queue.issue) {
    const prevState = queue.state;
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
    await updateQueueIssue(queue.issue, makeState('busy', {
      activeRequestId: String(task.requestId),
      warmUntil: new Date(Date.now() + BUSY_HOLD_MS).toISOString()
    }));
  }

  const result = await executeTask(task);
  let failedTask = task;
  let failure = result;

  if (result.ok) {
    const warm = await warmLoop(queue && queue.issue);
    if (warm && warm.action === 'task_failed') {
      failedTask = warm.task;
      failure = warm.result;
    } else {
      if (warm && warm.action !== 'skipped' && warm.action !== 'sleep' && warm.action !== 'timeout') {
        console.warn(`[runner] warm loop ended with unexpected action: ${warm.action}`);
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
