function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function decodeBase64(content) {
  const binary = atob(String(content || "").replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

async function fetchLastReply(env) {
  const branch = env.GITHUB_BRANCH || "main";
  const res = await fetch(
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/last_reply.json?ref=${encodeURIComponent(branch)}`,
    {
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${env.GITHUB_PAT}`,
        "User-Agent": "Cloudflare-Pages-Agent",
        "X-GitHub-Api-Version": "2022-11-28"
      }
    }
  );

  if (res.status === 404) return null;
  if (!res.ok) {
    const error = await res.text();
    throw new Error(`GitHub contents API ${res.status}: ${error}`);
  }

  const data = await res.json();
  if (data && typeof data.content === "string") {
    if (data.encoding === "base64") return decodeBase64(data.content);
    return data.content;
  }
  return null;
}

async function handleStatus({ request, env }) {
  const auth = request.headers.get("Authorization");
  if (auth !== `Bearer ${env.ADMIN_SECRET}`) {
    return json({ error: "Неверный пароль" }, 401);
  }

  const url = new URL(request.url);
  const sinceParam = url.searchParams.get("since");

  const runsRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/runs?per_page=1`,
    {
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${env.GITHUB_PAT}`,
        "User-Agent": "Cloudflare-Pages-Agent",
        "X-GitHub-Api-Version": "2022-11-28"
      }
    }
  );

  if (!runsRes.ok) {
    const error = await runsRes.text();
    return json({ error: `GitHub Actions API ${runsRes.status}: ${error}` }, 502);
  }

  const runsData = await runsRes.json();
  const runs = Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs : [];
  const run = runs[0];

  if (!run) {
    return json({ status: "queued", conclusion: null, reply: null, content: null });
  }

  let status = run.status || "queued";

  // Не отдаём результат предыдущего запуска, если новый ещё не появился в GitHub.
  if (sinceParam && run.created_at) {
    const since = Date.parse(sinceParam);
    const created = Date.parse(run.created_at);
    if (Number.isFinite(since) && Number.isFinite(created) && created + 5000 < since) {
      status = "queued";
    }
  }

  const base = {
    status,
    conclusion: status === "completed" ? (run.conclusion || null) : null,
    runId: run.id || null,
    runUrl: run.html_url || null,
    updatedAt: run.updated_at || null,
    reply: null,
    content: null
  };

  if (status !== "completed") {
    return json(base);
  }

  try {
    const content = await fetchLastReply(env);
    return json({ ...base, reply: content, content });
  } catch (err) {
    return json({ ...base, error: err && err.message ? err.message : "Не удалось получить last_reply.json" }, 502);
  }
}

export async function onRequestGet(context) {
  return handleStatus(context);
}

export async function onRequestPost(context) {
  return handleStatus(context);
}
