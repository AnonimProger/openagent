#!/usr/bin/env node
/**
 * Deterministic verification for the self-improvement pipeline.
 *
 * Runs:
 *   1. git diff --check (whitespace/conflict markers)
 *   2. node --check for every project JS/MJS file
 *   3. JSON/YAML parsing for project configuration and workflows
 *   4. JavaScript unit tests (node --test on *.test.mjs in scripts/ and tests/)
 *   5. the complete Python unittest suite
 *
 * Returns a structured result and never calls an LLM. The runner combines this
 * with the read-only reviewer pass before merging a feature branch into main.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SELF_FILE = fileURLToPath(import.meta.url);

function truncate(value, max = 5000) {
  const text = String(value == null ? '' : value).replace(/\r/g, '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 80))}\n... [обрезано ${text.length - max + 80} симв.] ...\n${text.slice(-40)}`;
}

function runTool(command, args, options = {}) {
  const timeoutMs = options.timeoutMs || 300000;
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd || process.cwd(),
    // Never re-merge process.env here: callers pass a sanitized environment for
    // untrusted project tests, and merging would re-introduce runner secrets.
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true
  });
  const timedOut = Boolean(result.error && result.error.code === 'ETIMEDOUT');
  return {
    command,
    args,
    status: result.status == null ? 1 : result.status,
    ok: result.status === 0 && !result.error,
    timedOut,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? result.error.message : null,
    durationMs: Date.now() - started
  };
}

function listFiles(root, relativeDir, extensions, out) {
  const absolute = path.join(root, relativeDir);
  if (!fs.existsSync(absolute)) return;
  let entries;
  try {
    entries = fs.readdirSync(absolute, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const rel = path.join(relativeDir, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      listFiles(root, rel, extensions, out);
    } else if (entry.isFile() && extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))) {
      out.push(rel);
    }
  }
}

function pickPython(env) {
  if (env.PYTHON_BIN) return env.PYTHON_BIN;
  if (env.PYTHON) return env.PYTHON;
  return process.platform === 'win32' ? 'python' : 'python3';
}

/**
 * Unit tests must not depend on the GitHub Actions trigger or on pipeline
 * control flags that happen to be present in the runner environment.
 */
function buildTestEnv(env) {
  const testEnv = { ...env, PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of Object.keys(testEnv)) {
    if (
      key.startsWith('GITHUB_') ||
      key === 'FINAL_SCHEDULE_CONTROL' ||
      key === 'FINAL_SLOT_KIND' ||
      key === 'FINAL_SIGNAL_GATE_BYPASS'
    ) {
      delete testEnv[key];
    }
  }
  return testEnv;
}

function summarizeOutput(run) {
  const combined = [run.stdout, run.stderr].filter(Boolean).join('\n');
  return truncate(combined.trim(), 4500);
}

export function runProjectVerification(options = {}) {
  const cwd = path.resolve(options.cwd || process.cwd());
  const env = options.env || process.env;
  const checks = [];
  const startedAt = Date.now();

  // 1. Whitespace / conflict check against the base commit when supplied.
  if (options.base) {
    const args = ['diff', '--check', `${options.base}...HEAD`];
    const res = runTool('git', args, { cwd, env, timeoutMs: 30000 });
    checks.push({
      name: 'git diff --check',
      ok: res.ok,
      durationMs: res.durationMs,
      output: res.ok ? '' : summarizeOutput(res) || res.error || 'git diff --check failed'
    });
  }

  // 2. JavaScript syntax checks.
  const jsFiles = [];
  for (const dir of ['assets', 'functions', 'scripts']) {
    listFiles(cwd, dir, ['.js', '.mjs'], jsFiles);
  }
  if (fs.existsSync(path.join(cwd, 'sw.js'))) jsFiles.push('sw.js');
  jsFiles.sort();
  let jsFailed = null;
  const jsStarted = Date.now();
  for (const file of jsFiles) {
    if (path.resolve(cwd, file) === path.resolve(SELF_FILE)) {
      // Still checked: node --check is safe even for this file.
    }
    const res = runTool(process.execPath, ['--check', file], { cwd, env, timeoutMs: 30000 });
    if (!res.ok) {
      jsFailed = `${file}: ${summarizeOutput(res) || res.error || `exit ${res.status}`}`;
      break;
    }
  }
  checks.push({
    name: `node --check (${jsFiles.length} файлов)`,
    ok: !jsFailed,
    durationMs: Date.now() - jsStarted,
    output: jsFailed || ''
  });

  // 3. Parse JSON files and all workflow YAML files with Python/PyYAML.
  const py = pickPython(env);
  const configScript = [
    'import glob, json, sys, yaml',
    'errors = []',
    'for p in ["opencode.json", "opencode_catalog.json", "manifest.webmanifest", "fintech_bot/config.json", "fintech_bot/panel_store.json", "fintech_bot/state.json"]:',
    '    try:',
    '        with open(p, encoding="utf-8") as fh: json.load(fh)',
    '    except Exception as exc: errors.append(f"{p}: {exc}")',
    'for p in sorted(glob.glob(".github/workflows/*.yml") + glob.glob(".github/workflows/*.yaml")):',
    '    try:',
    '        with open(p, encoding="utf-8") as fh: yaml.safe_load(fh)',
    '    except Exception as exc: errors.append(f"{p}: {exc}")',
    'if errors:',
    '    print("\\n".join(errors)); sys.exit(1)'
  ].join('\n');
  const configRes = runTool(py, ['-X', 'utf8', '-c', configScript], {
    cwd,
    env: { ...env, PYTHONDONTWRITEBYTECODE: '1' },
    timeoutMs: 30000
  });
  checks.push({
    name: 'JSON/YAML конфигураций и workflows',
    ok: configRes.ok,
    durationMs: configRes.durationMs,
    output: configRes.ok ? '' : summarizeOutput(configRes) || configRes.error || 'parse error'
  });

  // 4. JavaScript unit tests for deterministic, dependency-free helpers.
  const jsTestFiles = [];
  for (const dir of ['scripts', 'tests']) {
    listFiles(cwd, dir, ['.test.mjs'], jsTestFiles);
  }
  jsTestFiles.sort();
  const jsTestsStarted = Date.now();
  let jsTestsFailed = null;
  if (jsTestFiles.length) {
    const jsTestsRes = runTool(process.execPath, ['--test', ...jsTestFiles], {
      cwd,
      // Tests get the same sanitized environment as Python: no workflow flags
      // or GITHUB_* runner variables can change their behavior.
      env: buildTestEnv(env),
      timeoutMs: Number(env.VERIFY_JS_TESTS_TIMEOUT_SEC || 120) * 1000
    });
    if (!jsTestsRes.ok) {
      jsTestsFailed = summarizeOutput(jsTestsRes) || jsTestsRes.error || `exit ${jsTestsRes.status}`;
    }
  }
  checks.push({
    name: `node --test (${jsTestFiles.length} файлов)`,
    ok: !jsTestsFailed,
    durationMs: Date.now() - jsTestsStarted,
    output: jsTestsFailed || ''
  });

  // 5. Full Python test suite.
  const testsRes = runTool(
    py,
    ['-X', 'utf8', '-m', 'unittest', 'discover', '-s', 'fintech_bot', '-p', 'test_*.py'],
    {
      cwd,
      // Keep test runs read-only for tracked __pycache__ artifacts and
      // deterministic regardless of the workflow trigger (schedule, dispatch, ...).
      env: buildTestEnv(env),
      timeoutMs: Number(env.VERIFY_TESTS_TIMEOUT_SEC || 300) * 1000
    }
  );
  checks.push({
    name: 'python unittest (fintech_bot)',
    ok: testsRes.ok,
    durationMs: testsRes.durationMs,
    output: testsRes.ok ? '' : summarizeOutput(testsRes) || testsRes.error || `exit ${testsRes.status}`
  });

  const failed = checks.filter((check) => !check.ok);
  return {
    ok: failed.length === 0,
    base: options.base || null,
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    checks,
    errors: failed.map((check) => `${check.name}: ${truncate(check.output, 1200)}`),
    summary: failed.length
      ? `Не пройдены проверки: ${failed.map((check) => check.name).join(', ')}`
      : `Все проверки пройдены (${checks.length})`
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF_FILE)) {
  const args = process.argv.slice(2);
  let base = '';
  let cwd = process.cwd();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--base' && args[i + 1]) {
      base = args[i + 1];
      i += 1;
    } else if (args[i] === '--cwd' && args[i + 1]) {
      cwd = args[i + 1];
      i += 1;
    }
  }
  const result = runProjectVerification({ cwd, base });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
