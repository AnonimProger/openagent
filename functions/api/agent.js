export async function onRequestPost({ request, env }) {
  const auth = request.headers.get("Authorization");
  if (auth !== `Bearer ${env.ADMIN_SECRET}`) {
    return new Response(JSON.stringify({ error: "Неверный пароль" }), { status: 401 });
  }

  const { prompt } = await request.json();
  if (!prompt || !prompt.trim()) {
    return new Response(JSON.stringify({ error: "Пустой запрос" }), { status: 400 });
  }

  const ghRes = await fetch(
    `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/dispatches`,
    {
      method: "POST",
      headers: {
        "Accept": "application/vnd.github+json",
        "Authorization": `Bearer ${env.GITHUB_PAT}`,
        "User-Agent": "Cloudflare-Pages-Agent"
      },
      body: JSON.stringify({
        event_type: "opencode-edit",
        client_payload: { prompt: prompt.trim() }
      })
    }
  );

  if (!ghRes.ok) {
    const err = await ghRes.text();
    return new Response(JSON.stringify({ error: err }), { status: 500 });
  }

  return new Response(JSON.stringify({ status: "queued" }), {
    headers: { "Content-Type": "application/json" }
  });
}
