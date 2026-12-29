#!/usr/bin/env node
/**
 * Delayed continuation dispatcher for failed or abandoned OpenAgent tasks.
 *
 * Each edit task branch stores `.openagent/task.json` with the original task
 * payload and lifecycle counters. This script lists remote `openagent/*`
 * branches, finds retryable metadata, updates the continuation counters on the
 * branch and dispatches `opencode-edit` again with `resumeBranch`.
 *
 * It only uses the built-in GitHub token, creates no external services and
 * never touches Telegram secrets.
 */

import process from 'node:process';
import { fileURLToPath } from 'node:url';

const API_BASE = String(process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
const TOKEN = process.env.GITHUB_TOKEN || '';
const REPO = process.env.GITHUB_REPOSITORY || '';
const MAIN_BRANCH = String(process.env.GITHUB_BRANCH || 'main').trim() || 'main';
const BRANCH_PREFIX = 'openagent/';
const METADATA_PATH = '.openagent/task.json';
const DISPATCH_EVENT_TYPE = 'opencode-edit';

function numberFromEnv(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function booleanFromEnv(value) {
  return /^(?:1|true|yes|on)$/i.test(String(value == null ? '' : value).trim());
}

export function parseContinuationConfig(env = process.env) {
  return {
    apiBase: String(env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
    token: env.GITHUB_TOKEN || '',
    repo: env.GITHUB_REPOSITORY || '',
    mainBranch: String(env.GITHUB_BRANCH || 'main').trim() || 'main',
    retryDelayMs: Math.max(0, numberFromEnv(env.CONTINUATION_RETRY_DELAY_MINUTES, 15)) * 60000,
    staleMs: Math.max(1, numberFromEnv(env.CONTINUATION_STALE_MINUTES, 60)) * 60000,
    maxPerRun: Math.max(0, Math.trunc(numberFromEnv(env.CONTINUATION_MAX_PER_RUN, 3))),
    maxCount: Math.max(0, Math.trunc(numberFromEnv(env.CONTINUATION_MAX_COUNT, 3))),
    maxAttempts: Math.max(1, Math.trunc(numberFromEnv(env.CONTINUATION_MAX_ATTEMPTS, 12))),
    dryRun: booleanFromEnv(env.CONTINUATION_DRY_RUN)
  };
}

function parseTimestamp(value) {
  if (!value) return 0;
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

function toUtcIso(value) {
  const ms = parseTimestamp(value);
  return new Date(ms > 0 ? ms : Date.now()).toISOString();
}

export function normalizeTaskMetadata(raw, branch = '') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const meta = { ...raw };
  if (branch) meta.branch = branch;
  const continuationsRaw = meta.continuations != null ? meta.continuations : meta.continuationCount;
  meta.continuations = Math.max(0, Math.trunc(Number(continuationsRaw) || 0));
  meta.attempts = Math.max(0, Math.trunc(Number(meta.attempts) || 0));
  const rawMaxContinuations = meta.maxContinuations != null ? Number(meta.maxContinuations) : NaN;
  meta.maxContinuations = Number.isFinite(rawMaxContinuations)
    ? Math.max(0, Math.trunc(rawMaxContinuations))
    : null;
  const rawMaxAttempts = meta.maxAttempts != null ? Number(meta.maxAttempts) : NaN;
  meta.maxAttempts = Number.isFinite(rawMaxAttempts)
    ? Math.max(1, Math.trunc(rawMaxAttempts))
    : null;
  meta.status = String(meta.status || '').trim().toLowerCase();
  meta.requestId = meta.requestId != null ? String(meta.requestId).trim() : '';
  meta.prompt = meta.prompt != null ? String(meta.prompt) : '';
  meta.mode = meta.mode === 'chat' ? 'chat' : 'edit';
  meta.selfImprove = Boolean(meta.selfImprove);
  return meta;
}

export function continuationDecision(metadata, branch, nowMs = Date.now(), config = {}) {
  const meta = normalizeTaskMetadata(metadata, branch);
  if (!meta) return { eligible: false, reason: 'no_metadata' };
  if (!String(branch || meta.branch || '').startsWith(BRANCH_PREFIX)) {
    return { eligible: false, reason: 'not_openagent_branch' };
  }
  if (['merged', 'cancelled', 'canceled', 'verified', 'completed', 'done', 'superseded'].includes(meta.status)) {
    return { eligible: false, reason: 'terminal_status' };
  }
  if (meta.mode === 'chat') return { eligible: false, reason: 'chat_task' };
  if (!meta.prompt.trim() && !meta.selfImprove) return { eligible: false, reason: 'empty_task' };

  const configuredMax = config.maxCount != null ? Math.max(0, Number(config.maxCount) || 0) : 3;
  const maxContinuations = Math.min(
    configuredMax,
    meta.maxContinuations != null ? meta.maxContinuations : configuredMax
  );
  if (meta.continuations >= maxContinuations) {
    return { eligible: false, reason: 'continuation_budget_exhausted', maxContinuations };
  }
  const maxAttempts = Math.min(
    config.maxAttempts != null ? Math.max(1, Number(config.maxAttempts) || 1) : 12,
    meta.maxAttempts != null ? meta.maxAttempts : 12
  );
  if (meta.attempts >= maxAttempts) {
    return { eligible: false, reason: 'attempt_budget_exhausted', maxAttempts };
  }

  const retryDelayMs = config.retryDelayMs != null ? Math.max(0, Number(config.retryDelayMs) || 0) : 15 * 60000;
  const staleMs = config.staleMs != null ? Math.max(1, Number(config.staleMs) || 1) : 60 * 60000;
  if (['failed', 'error', 'timeout'].includes(meta.status)) {
    const last = Math.max(
      parseTimestamp(meta.lastFailedAt),
      parseTimestamp(meta.lastAttemptAt),
      parseTimestamp(meta.updatedAt)
    );
    const waitLeft = last + retryDelayMs - nowMs;
    if (waitLeft > 0) return { eligible: false, reason: 'retry_delay', waitMs: waitLeft };
    return { eligible: true, reason: 'failed_retry', waitedMs: retryDelayMs };
  }
  if (['running', 'dispatched', 'preparing', 'queued', 'in_progress'].includes(meta.status)) {
    const last = Math.max(
      parseTimestamp(meta.lastAttemptAt),
      parseTimestamp(meta.lastDispatchedAt),
      parseTimestamp(meta.updatedAt)
    );
    const age = nowMs - last;
    if (age < staleMs) return { eligible: false, reason: 'active_or_stale_wait', waitMs: staleMs - age };
    return { eligible: true, reason: 'abandoned_retry', waitedMs: age };
  }
  return { eligible: false, reason: 'unknown_status' };
}

export function buildContinuationPayload(metadata, branch, config = {}, nowMs = Date.now()) {
  const meta = normalizeTaskMetadata(metadata, branch);
  if (!meta) return null;
  const requestId = meta.requestId || branch;
  const nextContinuation = meta.continuations + 1;
  const payload = {
    prompt: meta.prompt,
    mode: 'edit',
    selfImprove: meta.selfImprove,
    requestId,
    resumeBranch: branch,
    continuation: true,
    continuationId: `${requestId}-c${nextContinuation}`,
    source: meta.source || 'continuation',
    dispatchedAt: new Date(nowMs).toISOString()
  };
  if (meta.model) payload.model = String(meta.model);
  if (meta.agent) payload.agent = String(meta.agent);
  if (meta.forceUpgrade) payload.forceUpgrade = true;
  return payload;
}

function headers(extra = {}) {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${TOKEN}`,
    'User-Agent': 'OpenAgent-Continuation',
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra
  };
}

async function githubFetch(pathname, options = {}) {
  const url = pathname.startsWith('http') ? pathname : `${API_BASE}${pathname}`;
  const res = await fetch(url, {
    ...options,
    headers: headers(options.headers || {})
  });
  return res;
}

async function jsonOrNull(res) {
  try {
    return await res.json();
  } catch (err) {
    return null;
  }
}

function encodeRepoPath(value) {
  return String(value || '').split('/').map(encodeURIComponent).join('/');
}

async function listRemoteBranches() {
  const branches = [];
  for (let page = 1; page <= 20; page += 1) {
    const res = await githubFetch(`/repos/${REPO}/branches?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`GitHub branches API failed: HTTP ${res.status}`);
    const parsed = await jsonOrNull(res);
    if (!Array.isArray(parsed)) throw new Error('GitHub branches API returned invalid payload');
    for (const entry of parsed) {
      if (entry && typeof entry.name === 'string' && entry.name.startsWith(BRANCH_PREFIX)) {
        branches.push(entry.name);
      }
    }
    if (parsed.length < 100) break;
  }
  return branches;
}

async function readBranchMetadata(branch) {
  const res = await githubFetch(
    `/repos/${REPO}/contents/${encodeRepoPath(METADATA_PATH)}?ref=${encodeURIComponent(branch)}`
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`metadata GET ${branch}: HTTP ${res.status}`);
  const data = await jsonOrNull(res);
  if (!data || typeof data.content !== 'string') return null;
  const decoded = Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch (err) {
    return null;
  }
  const meta = normalizeTaskMetadata(parsed, branch);
  if (!meta) return null;
  meta._sha = data.sha || '';
  return meta;
}

async function isBranchMerged(branch, mainBranch = MAIN_BRANCH) {
  const res = await githubFetch(
    `/repos/${REPO}/compare/${encodeURIComponent(mainBranch)}...${encodeURIComponent(branch)}`
  );
  if (res.status === 404) return true;
  if (!res.ok) {
    console.warn(`[continuation] compare ${branch} failed: HTTP ${res.status}`);
    return false;
  }
  const data = await jsonOrNull(res);
  return Boolean(data && Number(data.ahead_by) === 0);
}

async function deleteMergedBranch(branch) {
  const res = await githubFetch(
    `/repos/${REPO}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`,
    { method: 'DELETE' }
  );
  if (res.status === 204 || res.status === 200 || res.status === 422 || res.status === 404) return true;
  console.warn(`[continuation] failed to delete merged branch ${branch}: HTTP ${res.status}`);
  return false;
}

async function updateBranchMetadata(branch, metadata, sha, message) {
  const payload = { ...metadata };
  delete payload._sha;
  const res = await githubFetch(`/repos/${REPO}/contents/${encodeRepoPath(METADATA_PATH)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      content: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8').toString('base64'),
      sha,
      branch
    })
  });
  const data = await jsonOrNull(res);
  if (!res.ok) {
    const detail = data && data.message ? data.message : `HTTP ${res.status}`;
    return { ok: false, error: detail };
  }
  return { ok: true, sha: data && data.content && data.content.sha ? data.content.sha : '' };
}

async function dispatchContinuation(payload) {
  const res = await githubFetch(`/repos/${REPO}/dispatches`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event_type: DISPATCH_EVENT_TYPE,
      client_payload: payload
    })
  });
  if (res.status === 204 || res.status === 201 || res.status === 200) return { ok: true };
  const data = await jsonOrNull(res);
  return { ok: false, error: data && data.message ? data.message : `HTTP ${res.status}` };
}

export function selectNewestByRequest(metas) {
  const groups = new Map();
  for (const meta of metas) {
    const key = meta.requestId || meta.branch;
    const current = groups.get(key);
    if (!current) {
      groups.set(key, meta);
      continue;
    }
    const currentTime = parseTimestamp(current.updatedAt);
    const nextTime = parseTimestamp(meta.updatedAt);
    if (
      nextTime > currentTime
      || (nextTime === currentTime && meta.attempts > current.attempts)
      || (nextTime === currentTime && meta.attempts === current.attempts && meta.continuations > current.continuations)
    ) {
      groups.set(key, meta);
    }
  }
  return Array.from(groups.values());
}

export async function runContinuation(env = process.env, nowMs = Date.now()) {
  const config = parseContinuationConfig(env);
  if (!config.token) throw new Error('GITHUB_TOKEN is required');
  if (!config.repo || !config.repo.includes('/')) throw new Error('GITHUB_REPOSITORY is required');

  const branchNames = await listRemoteBranches();
  const metas = [];
  const unmanagedBranches = [];
  for (const branch of branchNames) {
    try {
      const meta = await readBranchMetadata(branch);
      if (meta) metas.push(meta);
      else {
        unmanagedBranches.push(branch);
        console.log(`[continuation] skip ${branch}: no task metadata`);
      }
    } catch (err) {
      console.warn(`[continuation] skip ${branch}: ${err.message}`);
    }
  }

  const selected = selectNewestByRequest(metas);
  const summary = {
    scannedBranches: branchNames.length,
    metadataBranches: metas.length,
    candidates: selected.length,
    dispatched: [],
    skipped: [],
    cleanedMerged: [],
    dryRun: config.dryRun
  };

  // Old branches created before task metadata existed cannot be resumed, but
  // merged ones can still be cleaned up so they do not accumulate forever.
  for (const branch of unmanagedBranches) {
    try {
      if (await isBranchMerged(branch, config.mainBranch)) {
        if (config.dryRun) {
          summary.skipped.push({ branch, reason: 'merged_into_main' });
        } else {
          const removed = await deleteMergedBranch(branch);
          if (removed) summary.cleanedMerged.push(branch);
          else summary.skipped.push({ branch, reason: 'merged_cleanup_failed' });
        }
      } else {
        summary.skipped.push({ branch, reason: 'no_task_metadata' });
      }
    } catch (err) {
      summary.skipped.push({ branch, reason: `compare_error: ${err.message}` });
    }
  }

  for (const meta of selected) {
    const branch = meta.branch;
    try {
      if (await isBranchMerged(branch, config.mainBranch)) {
        summary.skipped.push({ branch, reason: 'merged_into_main' });
        if (!config.dryRun) {
          const removed = await deleteMergedBranch(branch);
          if (removed) summary.cleanedMerged.push(branch);
        }
        continue;
      }
    } catch (err) {
      summary.skipped.push({ branch, reason: `compare_error: ${err.message}` });
      continue;
    }

    const decision = continuationDecision(meta, branch, nowMs, config);
    if (!decision.eligible) {
      summary.skipped.push({ branch, reason: decision.reason });
      continue;
    }
    if (summary.dispatched.length >= config.maxPerRun) {
      summary.skipped.push({ branch, reason: 'max_per_run' });
      continue;
    }

    const payload = buildContinuationPayload(meta, branch, config, nowMs);
    if (!payload) {
      summary.skipped.push({ branch, reason: 'payload_unavailable' });
      continue;
    }
    if (config.dryRun) {
      summary.dispatched.push({ branch, requestId: payload.requestId, dryRun: true, reason: decision.reason });
      continue;
    }

    const nowIso = new Date(nowMs).toISOString();
    const nextContinuations = meta.continuations + 1;
    const updatedMeta = {
      ...meta,
      branch,
      requestId: payload.requestId,
      continuations: nextContinuations,
      status: 'dispatched',
      lastDispatchedAt: nowIso,
      lastContinuationAt: nowIso,
      updatedAt: nowIso,
      continuationId: payload.continuationId,
      lastContinuationReason: decision.reason
    };
    const put = await updateBranchMetadata(
      branch,
      updatedMeta,
      meta._sha,
      `chore: dispatch continuation ${nextContinuations} for ${payload.requestId} [skip ci]`
    );
    if (!put.ok) {
      summary.skipped.push({ branch, reason: `metadata_update_failed: ${put.error}` });
      continue;
    }
    const dispatch = await dispatchContinuation(payload);
    if (!dispatch.ok) {
      const rollback = {
        ...meta,
        branch,
        status: 'failed',
        updatedAt: new Date().toISOString(),
        lastErrorType: 'dispatch_failed',
        lastError: `Не удалось запустить продолжение: ${dispatch.error}`
      };
      delete rollback._sha;
      if (put.sha) {
        await updateBranchMetadata(
          branch,
          rollback,
          put.sha,
          `chore: rollback continuation dispatch for ${payload.requestId} [skip ci]`
        );
      }
      summary.skipped.push({ branch, reason: `dispatch_failed: ${dispatch.error}` });
      continue;
    }
    summary.dispatched.push({
      branch,
      requestId: payload.requestId,
      continuationId: payload.continuationId,
      continuations: nextContinuations,
      reason: decision.reason
    });
    console.log(
      `[continuation] dispatched ${payload.requestId} on ${branch} ` +
      `(${decision.reason}, continuation ${nextContinuations})`
    );
  }

  return summary;
}

async function main() {
  const summary = await runContinuation(process.env, Date.now());
  console.log(JSON.stringify(summary, null, 2));
  if (process.env.GITHUB_OUTPUT) {
    try {
      const fs = await import('node:fs');
      fs.appendFileSync(
        process.env.GITHUB_OUTPUT,
        `dispatched=${summary.dispatched.length}\nskipped=${summary.skipped.length}\n`,
        'utf8'
      );
    } catch (err) {
      console.warn(`[continuation] failed to write GITHUB_OUTPUT: ${err.message}`);
    }
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error(`[continuation] fatal error: ${err && err.message ? err.message : err}`);
    process.exitCode = 1;
  });
}
