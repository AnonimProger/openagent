function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function githubHeaders(env) {
  return {
    "Accept": "application/vnd.github+json",
    "Authorization": `Bearer ${env.GITHUB_PAT}`,
    "User-Agent": "Cloudflare-Pages-Agent",
    "X-GitHub-Api-Version": "2022-11-28"
  };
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
    { headers: githubHeaders(env) }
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

function parseReplyContent(content) {
  if (content == null) return null;
  if (typeof content === "object") return content;
  const trimmed = String(content).trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    if (typeof parsed === "string") return { reply: parsed };
  } catch (e) {}
  return { reply: trimmed };
}

function normalizeReplyData(parsed) {
  if (!parsed || typeof parsed !== "object") return null;
  const reply = typeof parsed.reply === "string" ? parsed.reply.trim() : "";
  if (!reply) return null;
  const idValue = parsed.id != null ? parsed.id : parsed.requestId != null ? parsed.requestId : parsed.request_id;
  let changedFiles = [];
  const filesValue = parsed.changed_files != null ? parsed.changed_files : parsed.changedFiles;
  if (Array.isArray(filesValue)) {
    changedFiles = filesValue
      .map((item) => (typeof item === "string" ? item : item && (item.filename || item.path || item.name)))
      .filter(Boolean)
      .map(String);
  }
  return {
    ...parsed,
    id: idValue != null ? String(idValue).trim() : "",
    reply,
    changed_files: changedFiles
  };
}

async function fetchLatestCommit(env, since) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const headers = githubHeaders(env);

  const listRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits?per_page=1`,
    { headers }
  );
  if (!listRes.ok) {
    const error = await listRes.text();
    throw new Error(`GitHub commits API ${listRes.status}: ${error}`);
  }

  const list = await listRes.json();
  const first = Array.isArray(list) ? list[0] : null;
  if (!first || !first.sha) return null;

  const detailRes = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/commits/${first.sha}`,
    { headers }
  );
  if (!detailRes.ok) {
    const error = await detailRes.text();
    throw new Error(`GitHub commit API ${detailRes.status}: ${error}`);
  }

  const detail = await detailRes.json();
  const commitDate =
    (detail.commit && detail.commit.committer && detail.commit.committer.date) ||
    (detail.commit && detail.commit.author && detail.commit.author.date) ||
    (first.commit && first.commit.committer && first.commit.committer.date) ||
    (first.commit && first.commit.author && first.commit.author.date) ||
    null;

  if (since && commitDate) {
    const sinceMs = Date.parse(since);
    const commitMs = Date.parse(commitDate);
    if (Number.isFinite(sinceMs) && Number.isFinite(commitMs) && commitMs < sinceMs) {
      return null;
    }
  }

  const message =
    (detail.commit && detail.commit.message) ||
    (first.commit && first.commit.message) ||
    "AI update";
  const files = Array.isArray(detail.files) ? detail.files : [];

  return {
    sha: detail.sha || first.sha,
    message: String(message).trim(),
    date: commitDate,
    files: files.map((file) => file && file.filename).filter(Boolean)
  };
}

async function handleLatest(env) {
  try {
    const content = await fetchLastReply(env);
    const parsed = normalizeReplyData(parseReplyContent(content));
    return json({
      status: "completed",
      conclusion: parsed ? "success" : null,
      replyReady: Boolean(parsed),
      replyData: parsed,
      reply: content,
      content,
      isFallback: false,
      latest: true
    });
  } catch (err) {
    return json({ error: err && err.message ? err.message : "Не удалось получить last_reply.json" }, 502);
  }
}

async function handleStatus({ request, env }) {
  const auth = request.headers.get("Authorization");
  if (auth !== `Bearer ${env.ADMIN_SECRET}`) {
    return json({ error: "Неверный пароль" }, 401);
  }

  const url = new URL(request.url);

  if (url.searchParams.get("latest") === "1" || url.searchParams.get("latest") === "true") {
    return handleLatest(env);
  }

  const sinceParam = url.searchParams.get("since");
  const requestId = String(url.searchParams.get("requestId") || "").trim();
  const requestedMode = url.searchParams.get("mode") === "chat" ? "chat" : "edit";

  const runsRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/runs?per_page=1`,
    { headers: githubHeaders(env) }
  );

  if (!runsRes.ok) {
    const error = await runsRes.text();
    return json({ error: `GitHub Actions API ${runsRes.status}: ${error}` }, 502);
  }

  const runsData = await runsRes.json();
  const runs = Array.isArray(runsData.workflow_runs) ? runsData.workflow_runs : [];
  const run = runs[0];

  if (!run) {
    return json({ status: "queued", conclusion: null, reply: null, content: null, replyReady: false, replyData: null });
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

  const startedAt = run.started_at || run.created_at || null;
  const updatedAt = run.updated_at || null;
  const durationMs =
    startedAt && updatedAt
      ? Math.max(0, Date.parse(updatedAt) - Date.parse(startedAt))
      : null;

  const base = {
    status,
    conclusion: status === "completed" ? (run.conclusion || null) : null,
    runId: run.id || null,
    runUrl: run.html_url || null,
    startedAt,
    updatedAt,
    durationMs,
    requestId: requestId || null,
    replyReady: false,
    replyData: null,
    reply: null,
    content: null
  };

  if (status !== "completed") {
    return json(base);
  }

  try {
    const content = await fetchLastReply(env);
    const parsed = normalizeReplyData(parseReplyContent(content));
    const matchesRequest = requestId
      ? Boolean(parsed && parsed.id && parsed.id === requestId)
      : Boolean(parsed);

    if (parsed && matchesRequest) {
      return json({
        ...base,
        reply: content,
        content,
        replyData: parsed,
        replyReady: true,
        isFallback: false
      });
    }

    if (run.conclusion === "success" && requestId) {
      const since = sinceParam || run.created_at || run.started_at || null;
      const commit = await fetchLatestCommit(env, since);
      if (commit) {
        const fallbackReplyData = {
          status: "ok",
          id: requestId,
          mode: requestedMode,
          reply: commit.message,
          changed_files: commit.files,
          sha: commit.sha,
          isFallback: true
        };
        return json({
          ...base,
          reply: content,
          content,
          replyData: fallbackReplyData,
          replyReady: true,
          isFallback: true
        });
      }
    }

    return json({
      ...base,
      reply: content,
      content,
      replyData: parsed,
      replyReady: Boolean(parsed && matchesRequest),
      isFallback: false
    });
  } catch (err) {
    return json({
      ...base,
      error: err && err.message ? err.message : "Не удалось получить last_reply.json"
    }, 502);
  }
}

export async function onRequestGet(context) {
  return handleStatus(context);
}

export async function onRequestPost(context) {
  return handleStatus(context);
}
