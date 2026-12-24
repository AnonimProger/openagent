function buildPrefix(mode, requestId) {
  const id = requestId ? String(requestId).trim() : "";
  const idNote = id
    ? `Обязательно укажи "id": "${id}" в файле last_reply.json.`
    : "";

  if (mode === "chat") {
    return [
      "РЕЖИМ РАБОТЫ: ЧАТ (ТОЛЬКО ВОПРОСЫ).",
      "Ты только отвечаешь на вопросы пользователя. Запрещено изменять код проекта, конфигурацию, файлы в папке files/ и любые другие файлы репозитория.",
      "Единственное разрешённое действие — записать свой ответ пользователю в файл last_reply.json в корне репозитория.",
      `Формат last_reply.json: {"id": "${id || "<requestId>"}", "mode": "chat", "reply": "текст ответа пользователю"}.`,
      idNote,
      "Не вноси никаких правок в проект."
    ].filter(Boolean).join("\n");
  }

  return [
    "РЕЖИМ РАБОТЫ: РЕДАКТИРОВАНИЕ.",
    "Ты можешь изменять код и файлы проекта для выполнения задачи пользователя.",
    "После завершения работы обязательно запиши в файл last_reply.json в корне репозитория понятный отчёт на русском языке о том, что сделано.",
    `Формат last_reply.json: {"id": "${id || "<requestId>"}", "mode": "edit", "reply": "краткий отчёт по пунктам", "changed_files": ["изменённый файл"], "note": "что проверить вручную (необязательно)"}.`,
    idNote,
    "В поле reply кратко перечисли конкретные изменения: что добавлено, исправлено или удалено."
  ].filter(Boolean).join("\n");
}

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

  const { prompt, mode, requestId } = await request.json();
  if (!prompt || !prompt.trim()) {
    return new Response(JSON.stringify({ error: "Пустой запрос" }), { status: 400 });
  }

  const selectedMode = normalizeMode(mode);
  const selectedRequestId = requestId ? String(requestId).trim() : "";
  const prefix = buildPrefix(selectedMode, selectedRequestId);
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
        client_payload: {
          prompt: fullPrompt,
          mode: selectedMode,
          requestId: selectedRequestId
        }
      })
    }
  );

  if (!ghRes.ok) {
    const err = await ghRes.text();
    return new Response(JSON.stringify({ error: err }), { status: 500 });
  }

  return new Response(
    JSON.stringify({
      status: "queued",
      mode: selectedMode,
      requestId: selectedRequestId,
      dispatchedAt
    }),
    { headers: { "Content-Type": "application/json" } }
  );
}
