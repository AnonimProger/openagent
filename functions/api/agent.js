const CHAT_PREFIX = [
  "РЕЖИМ РАБОТЫ: ЧАТ (ТОЛЬКО ВОПРОСЫ).",
  "Ты только отвечаешь на вопросы пользователя. Запрещено изменять код проекта, конфигурацию, файлы в папке files/ и любые другие файлы репозитория.",
  "Единственное разрешённое действие — записать свой ответ пользователю в файл last_reply.json в корне репозитория.",
  "Формат last_reply.json: {\"reply\": \"текст ответа пользователю\"}. Не вноси никаких правок в проект."
].join("\n");

const EDIT_PREFIX = [
  "РЕЖИМ РАБОТЫ: РЕДАКТИРОВАНИЕ.",
  "Ты можешь изменять код и файлы проекта для выполнения задачи пользователя.",
  "После завершения работы обязательно запиши в файл last_reply.json в корне репозитория краткий отчёт о том, что сделано.",
  "Формат last_reply.json: {\"reply\": \"краткий отчёт о выполненных изменениях\"}."
].join("\n");

function normalizeMode(mode) {
  const value = String(mode || "").trim().toLowerCase();
  if (["chat", "readonly", "read-only", "question", "questions", "вопросы", "чат"].includes(value)) {
    return "chat";
  }
  return "edit";
}

export async function onRequestPost({ request, env }) {
  const auth = request.headers.get("Authorization");
  if (auth !== `Bearer ${env.ADMIN_SECRET}`) {
    return new Response(JSON.stringify({ error: "Неверный пароль" }), { status: 401 });
  }

  const { prompt, mode } = await request.json();
  if (!prompt || !prompt.trim()) {
    return new Response(JSON.stringify({ error: "Пустой запрос" }), { status: 400 });
  }

  const selectedMode = normalizeMode(mode);
  const prefix = selectedMode === "chat" ? CHAT_PREFIX : EDIT_PREFIX;
  const fullPrompt = `${prefix}\n\nЗапрос пользователя:\n${prompt.trim()}`;
  const dispatchedAt = new Date().toISOString();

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
        client_payload: { prompt: fullPrompt, mode: selectedMode }
      })
    }
  );

  if (!ghRes.ok) {
    const err = await ghRes.text();
    return new Response(JSON.stringify({ error: err }), { status: 500 });
  }

  return new Response(
    JSON.stringify({ status: "queued", mode: selectedMode, dispatchedAt }),
    { headers: { "Content-Type": "application/json" } }
  );
}
