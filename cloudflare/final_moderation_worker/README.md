# FinAl Moderation Worker

Cloudflare Worker для `@openfinalbot`: премодерация черновиков из `FinAlTesting` в `@StonksFinAl`, кэширование `file_id`, асимметричный таймаут и атрибуция подписок по именным invite-ссылкам.

## Что делает

- `POST /draft` (Bearer `MODERATION_SECRET`) — принимает `{post, clean_html, media_base64?, media_name?, media_mime?}` от `publisher.py`, отправляет превью в `TG_TEST_CHANNEL_ID` с кнопками `pub:<id>`, `reg:<id>`, `skp:<id>`, `txt:<id>`, сохраняет черновик и `file_id` в KV `DRAFTS`.
- `POST /webhook` — проверяет `X-Telegram-Bot-Api-Secret-Token`, обрабатывает `callback_query` (белый список `ADMIN_TG_USER_IDS`, быстрый `answerCallbackQuery`, идемпотентность по статусу `pending`) и `chat_member`/`my_chat_member` (атрибуция по `invite_link.name`).
- `POST /link` (Bearer `MODERATION_SECRET`) — создаёт именную ссылку через `createChatInviteLink` (name ≤ 32 символов, без одновременных `member_limit` и `creates_join_request`). Все трекинговые ссылки должен создавать сам бот `@openfinalbot`.
- `GET /link-stats?name=...` (Bearer) — статистика joined/left по ссылке.
- **Cron `*/15 * * * *`** — верифицированные посты (`verifier_passed != false`, `SignalScore >= 70`, не `light_irony`) автопубликуются через 90 минут; `light_irony`, посты с предупреждениями верификатора или `SignalScore < 70` автоотменяются через 120 минут. При сетевой ошибке Telegram — уведомление админу, до 3 попыток.

## Деплой

```bash
cd cloudflare/final_moderation_worker
wrangler kv namespace create DRAFTS
# вставьте id в wrangler.toml
wrangler secret put TG_BOT_TOKEN
wrangler secret put WEBHOOK_SECRET
wrangler secret put MODERATION_SECRET
wrangler secret put ADMIN_TG_USER_IDS       # "123456789,987654321"
wrangler secret put TG_TEST_CHANNEL_ID
wrangler secret put TG_ADMIN_CHAT_ID
wrangler secret put GITHUB_TOKEN            # для repository_dispatch (contents/actions: write)
wrangler deploy
```

После деплоя:

```bash
curl "https://api.telegram.org/bot$TG_BOT_TOKEN/setWebhook" \
  -d "url=https://<worker-domain>/webhook" \
  -d "secret_token=$WEBHOOK_SECRET" \
  -d 'allowed_updates=["callback_query","chat_member","my_chat_member"]'
```

Новый workflow `.github/workflows/final-planner.yml` уже передаёт в шаг `Publish to Telegram`:

```yaml
MODERATION_ENABLED: ${{ secrets.MODERATION_ENABLED || 'true' }}
MODERATION_WORKER_URL: ${{ secrets.MODERATION_WORKER_URL }}
MODERATION_SECRET: ${{ secrets.MODERATION_SECRET }}
```

Если в секретах репозитория заданы `MODERATION_WORKER_URL` и `MODERATION_SECRET`, премодерация включается автоматически; если URL не задан, публикация идёт напрямую в канал. Защищённый `fintech-autopost.yml` не изменялся, его ручной запуск публикует напрямую.

`callback_data` строго ≤ 64 байт UTF-8: латинский префикс + `:` + 8-символьный id; сам черновик хранится в KV. Кнопки используют семантические `style: success/primary/danger` Bot API 10.x.
