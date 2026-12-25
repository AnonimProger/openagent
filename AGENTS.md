# AGENTS.md

## Обязательный отчёт в `last_reply.json`

В конце **каждой** задачи — и в режиме `chat`, и в режиме `edit` — обязательно записывай понятный отчёт на русском языке в файл `last_reply.json` в корне репозитория. После деплоя этот файл доступен как статический по URL `/last_reply.json`.

Формат файла:

```json
{
  "id": "<requestId из запроса>",
  "mode": "edit",
  "status": "ok",
  "reply": "Понятный текстовый отчёт о выполненной работе",
  "changed_files": ["index.html"],
  "note": "Короткая заметка, что проверить вручную (необязательно)"
}
```

### Режим `edit`

- В поле `reply` кратко перечисли конкретные изменения по пунктам: что добавлено, исправлено или удалено.
- В `changed_files` укажи массив путей изменённых файлов.
- При необходимости добавь короткую заметку `note` о том, что нужно проверить вручную.
- Укажи `id` из запроса (если он передан), `"mode": "edit"` и `"status": "ok"`.

### Режим `chat`

- В поле `reply` запиши прямой ответ на вопрос пользователя.
- Укажи `id` из запроса (если он передан), `"mode": "chat"` и `"status": "ok"`.
- Не изменяй файлы проекта.

### Служебные поля и ошибки

- `scripts/agent-runner.mjs` сам добавляет к успешному отчёту `attemptsUsed`, `runId`, `model`, `agent` и `completedAt` — агенту их писать не нужно.
- Допустимые значения `status`: `ok`, `error`, `cancelled`. Отчёт со статусом `cancelled` раннер записывает сам при мягкой отмене пользователем; повторные попытки для отменённой задачи не запускаются.
- В отчётах также сохраняются выбранные `model` и `agent` (если они переданы в задаче).
- Если задачу не удалось выполнить после всех попыток, раннер сам записывает отчёт с ошибкой:

```json
{
  "id": "<requestId>",
  "mode": "edit",
  "status": "error",
  "errorType": "rate_limit | timeout | no_reply | runtime_error",
  "attemptsUsed": 3,
  "runId": 123456789,
  "timestamp": "2026-01-01T00:00:00.000Z",
  "reply": "Не удалось выполнить задачу...",
  "changed_files": []
}
```

- `errorType` показывает причину: `rate_limit`, `timeout`, `no_reply` (не создан/не совпал `last_reply.json`), `user_aborted` (отмена пользователем) или `runtime_error`.
- `attemptsUsed` — сколько попыток на разных раннерах уже использовано.
- `runId` — идентификатор запуска GitHub Actions, к которому относится отчёт.

## Синхронизация каталога моделей

- Служебный режим `sync_models` выполняется раннером без вызова LLM и без записи `last_reply.json`: он собирает версию CLI, список моделей и агентов и атомарно обновляет `opencode_catalog.json`, после чего коммитит только этот файл с `[skip ci]` и остаётся тёплым.
- Синхронизация не должна раскрывать или сохранять значения секретов: проверяется только наличие переменных окружения провайдеров.
- При ошибке синхронизации непустой каталог сохраняется, а текст ошибки попадает в `lastSyncError` и `syncStatus` служебного issue.

## Ограничения облачного запуска

Запрещено изменять и удалять защищённые файлы: `functions/`, в том числе backend FinAl Studio `functions/api/final/*`, `.github/workflows/ai-agent.yml`, `.github/workflows/fintech-autopost.yml`, `.github/workflows/final-*.yml`, `scripts/agent-runner.mjs`, `opencode.json`, `opencode_catalog.json` и блок `#ai-chat` в `index.html`. Это ограничение действует и для агента в облачном запуске, и для задач, запущенных из интерфейса.

Инфраструктура FinAl Studio работает только на существующих Cloudflare Pages Functions и GitHub Actions: без дополнительных сервисов, KV и D1, без новых обязательных переменных окружения. Используются существующие env Pages `ADMIN_SECRET`, `GITHUB_PAT`, `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`. Секреты Telegram (`TG_BOT_TOKEN`, `TG_CHANNEL_ID`, `TG_TEST_CHANNEL_ID`) допустимы только в шагах публикации и алертов GitHub Actions — никогда в Pages Functions, LLM, сборе или генерации. Медиа хранится в приватном draft release `final-media-vault`, а не в Git.

Файлы `fintech_bot/config.json` и `fintech_bot/editorial_prompt.md` разрешено редактировать через чат OpenAgent только по прямому запросу пользователя.

## Расположение

`last_reply.json` должен лежать в корне проекта (рядом с `index.html`), чтобы после деплоя сайта он был доступен как `/last_reply.json`.
