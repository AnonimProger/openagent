import {
  json,
  requireSession,
  readBody,
  repoApi,
  githubHeaders,
  branch
} from './_shared.js';

export async function onRequestGet({ request, env }) {
  const unauthorized = await requireSession(request, env);
  if (unauthorized) return unauthorized;
  try {
    const url = new URL(request.url);
    const requestIdFilter = (url.searchParams.get('request_id') || '').trim();
    const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') || 20)));
    const res = await fetch(
      `${repoApi(env)}/actions/workflows/final-control.yml/runs?per_page=${limit}`,
      { headers: githubHeaders(env) }
    );
    if (!res.ok) {
      const detail = await res.text();
      return json({ ok: false, error: `GitHub Actions API ${res.status}: ${detail.slice(0, 240)}` }, 502);
    }
    const payload = await res.json();
    const rawRuns = Array.isArray(payload.workflow_runs) ? payload.workflow_runs : [];
    const runs = rawRuns.map((run) => {
      const title = String(run.display_title || run.name || '');
      const reqMatch = title.match(/request[:\s]+([A-Za-z0-9_.:-]+)/i);
      return {
        id: run.id,
        run_number: run.run_number,
        name: run.name,
        display_title: title,
        event: run.event,
        status: run.status,
        conclusion: run.conclusion,
        created_at: run.created_at,
        updated_at: run.updated_at,
        html_url: run.html_url,
        head_branch: run.head_branch,
        head_sha: run.head_sha,
        request_id: reqMatch ? reqMatch[1] : null
      };
    });
    const filtered = requestIdFilter
      ? runs.filter((run) => run.request_id === requestIdFilter || run.display_title.includes(requestIdFilter))
      : runs;
    return json({ ok: true, workflow: 'final-control.yml', branch: branch(env), runs: filtered }, 200);
  } catch (error) {
    return json({ ok: false, error: error && error.message ? error.message : 'Failed to load runs' }, 502);
  }
}
