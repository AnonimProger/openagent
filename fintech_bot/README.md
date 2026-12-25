# FinAl Autopost v2

Автономная система автопостинга для FinTech и IT Telegram-канала **FinAl** (`@StonksFinAl`), точка отстройки **«Деньги × Архитектура»**. Бот-публикатор: `@openfinalbot`.

## Архитектура конвейера

1. **Сбор и кластеризация** — `collector.py` собирает RSS, Google News и публичные Telegram-каналы (как индикатор резонанса, не для рерайта), дедуплицирует и вызывает `clusterer.py`: кросс-языковая кластеризация по алиасам сущностей и TF-IDF косинусу, затем `SignalScore` (0–100).
   - `SignalScore < 50` — слот пропускается без вызова LLM (`should_post: false`).
   - `SignalScore >= 70` — флагманский режим (`deep_signal`, полный текст + живой график).
   - Компоненты: `S_cluster` (0–30), `S_source` (0–25), `S_quant` (0–20), `S_fit` (0–15), `S_novelty` (-30…+10).
2. **Полный текст** — `extractor.py` (trafilatura с откатом на BeautifulSoup) извлекает 4–6 тыс. знаков первоисточников для топ-кластеров. Извлечённый текст — эталон для фактчекинга.
3. **Рыночные данные и визуал** — `enricher.py` подтягивает реальные ряды из бесплатных API: MOEX ISS, ЦБ РФ, FRED CSV, SEC EDGAR XBRL, CoinGecko Demo, Finnhub Free. **yfinance/Yahoo Finance не используется** (блокирует облачные IP, HTTP 429). `visual_router.py` выбирает формат: анимированный MP4-график (matplotlib + ffmpeg, 4–6 сек), PNG-график, KPI-карточка, чистый текст или нативный опрос, соблюдая антимонотонность (не более двух одинаковых форматов подряд).
4. **Генерация и верификация** — `generate_post.py` (OpenAI-совместимый API или OpenCode CLI с fallback-моделями) получает кандидатов, кластеры, полный текст и рыночные данные. `verifier.py` до публикации проверяет каждое число (regex + нормализация единиц: `12,4 млрд -> 1.24e10`), ИИ-штампы, Markdown-артефакты, баланс HTML, лимит длины и наличие ссылки. При ошибках — до 2 итераций самокоррекции с конкретным списком ошибок; при повторном провале публикация отменяется. Выход с кодом `42` — сигнал workflow повторить попытку на свежем раннере.
5. **Премодерация** — `publisher.py` умеет отправлять готовый черновик в Cloudflare Worker (`MODERATION_ENABLED=true`, `MODERATION_WORKER_URL`, `MODERATION_SECRET`) для одного клика в `FinAlTesting`. Worker (`cloudflare/final_moderation_worker/`) проверяет `X-Telegram-Bot-Api-Secret-Token`, белый список `ADMIN_TG_USER_IDS`, отвечает на `answerCallbackQuery`, кэширует серверный `file_id`, публикует по нему без повторной загрузки, ведёт `chat_member`-атрибуцию по именным invite-ссылкам и по Cron раз в 15 минут применяет асимметричный таймаут: верифицированные посты `SignalScore >= 70` — автопубликация через 90 минут; `light_irony`, посты с предупреждениями верификатора или `SignalScore < 70` — автоотмена через 120 минут.
6. **Память и самооптимизация** — `state.json` хранит `visualFormat`, `signalScore`, `verifier_passed`. `analytics_feedback.py` (Вс 22:00 МСК) парсит `t.me/s/StonksFinAl`, считает ERR48/ERV/R-индекс и обновляет веса рубрик в `config.json` через EMA (`alpha=0.25`), шаг ±4 п.п., порог холодного старта ≥5 постов на рубрику и полы исследования из `analytics.bounds`. `longread_draft.py` (Пт 18:00 МСК) готовит полуфабрикат лонгрида `fintech_bot/longreads/YYYY-WW.md` и 5 заголовков под Хабр, VC.ru и Smart-Lab — только для ручной редактуры.

## Секреты GitHub

| Секрет | Назначение |
| --- | --- |
| `TG_BOT_TOKEN` | Токен бота-публикатора. В `fintech-autopost.yml` передаётся только в шаг `Publish to Telegram`; в `final-analytics.yml` используется для `getChatMemberCount`. |
| `TG_CHANNEL_ID` | ID или username боевого канала; если пусто, используется `@StonksFinAl`. |
| `TG_TEST_CHANNEL_ID` | ID приватного тестового канала `FinAlTesting`. |
| `OPENROUTER_API_KEY` | Опционально: ключ OpenRouter для обхода бесплатных лимитов OpenCode. |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Опционально: любой OpenAI-совместимый API. |
| `COINGECKO_API_KEY` | Опционально: Demo-ключ CoinGecko (10 000 вызовов/мес). |
| `FINNHUB_API_KEY` | Опционально: Finnhub Free (котировки). |
| `MODERATION_ENABLED`, `MODERATION_WORKER_URL`, `MODERATION_SECRET` | Включают отправку черновика в Worker. |

Токены и приватный ID тестового канала не должны попадать в код, конфиг, логи или документацию.

## Расписание и планировщик

`fintech_bot/planner.py` подключён к `.github/workflows/final-planner.yml` и сам сопоставляет время запуска (UTC) с контент-планом по МСК: пиковые слоты 08:45 / 13:00 / 19:00 МСК, опросы в среду 19:00 и субботу 12:00, дайджест в воскресенье 19:00. Workflow получает из планировщика `should_run`, `rubric_hint`, `post_kind`, `slot_label` и запускает сбор, генерацию, обложку и публикацию только в активный слот (допуск на задержку GitHub Actions до 100 минут). Ручной запуск `FinAl Planner Autopost` (`workflow_dispatch`) работает с выбором слота.

Защищённый `.github/workflows/fintech-autopost.yml` не изменялся. Его прежние cron-запуски (11:30 и 19:30 МСК) теперь определяются в `collector.py` и `generate_post.py` по `GITHUB_EVENT_NAME=schedule` без `FINAL_SCHEDULE_CONTROL=true` и завершаются без сбора источников, вызова LLM и публикации; ручной `workflow_dispatch` этого workflow продолжает работать как раньше. Новый workflow передаёт в шаг `Publish to Telegram` переменные `MODERATION_ENABLED` (по умолчанию `true`), `MODERATION_WORKER_URL` и `MODERATION_SECRET`: если URL и секрет заданы, черновик уходит в Worker, иначе публикация идёт напрямую в канал.

## Настройка `config.json`

- `signals` — порог `minSignalScore`, флагманский `flagshipScore`, параметры кластеризации.
- `visual` — антимонотонность и параметры видео (4 fps, 5 сек, 1200×675).
- `verifier` — `maxCorrections`, `failOpen` (по умолчанию `false`).
- `moderation` — таймауты 90/120 минут, Cron 15 минут, до 3 попыток.
- `analytics` — `alpha`, `maxStepPp`, `minPostsPerRubric`, `bounds`.
- `contentPlan` — ритм 10–12 постов + 2 опроса + дайджест, пиковые слоты МСК и месячные фокусы.
- `externalFunnels` — разрешённые площадки и запрещённые в РФ с 01.01.2027 инструменты (Telegram Ads, посевы Telega.in, ВП, бартер, розыгрыши).
- `sources` — RSS (включая официальные ЦБ РФ, MOEX, OpenAI, DeepMind, Hugging Face), Google News-запросы (включая перехват анонсов Anthropic), Telegram-каналы только как индикатор резонанса (`telegramSignalOnly`).

## Обложки и форматы

- `visual_format`: `video_chart` (MP4 `fintech_cover.mp4`), `image_chart`, `kpi_card`, `plain_text`, `poll`.
- `light_irony` всегда публикуется чистым текстом без обложки.
- `coverMode`: `"card"` или `"ai_photo"`; `coverTheme`: `"dark"` / `"light"`; шрифты в `fintech_bot/assets/fonts/`.

## Безопасная ручная проверка

1. `Actions -> FinAl Planner Autopost -> Run workflow` (или `FinAl Autopost` для ручного прогона legacy-схемы).
2. `target_channel = test`, `dry_run = true`: artifact `final-planner-preview-attempt-1` с `fintech_post.json`, обложкой/видео и `final_plan.json`; в логах — слот, `signal_score`, `verifier_passed`, `visual_format`.
3. `target_channel = test`, `dry_run = false`: пост с `[TEST]` уйдёт в тестовый канал, `state.json` не изменится.
4. Только затем `target_channel = main`.

## Локальный запуск

```bash
pip install -r fintech_bot/requirements.txt
python fintech_bot/collector.py
python fintech_bot/test_smoke.py
python -m unittest fintech_bot/test_v2.py -v
```

Отдельные стадии можно запускать вручную:

```bash
python fintech_bot/clusterer.py --candidates /tmp/fintech_candidates.json --state fintech_bot/state.json
python fintech_bot/extractor.py --candidates /tmp/fintech_candidates.json
python fintech_bot/enricher.py --candidates /tmp/fintech_candidates.json
python fintech_bot/verifier.py --post /tmp/fintech_post.json --sources /tmp/fintech_sources.json
python fintech_bot/analytics_feedback.py --dry-run
python fintech_bot/longread_draft.py --dry-run
```

Переменные окружения публикации: `TG_BOT_TOKEN`, `TARGET_CHANNEL` (`test`/`main`), `TG_TEST_CHANNEL_ID`, `TG_CHANNEL_ID`, `DRY_RUN` (`true`/`false`).

## Правовой контур 2027

С 1 января 2027 года в РФ запрещена реклама в Telegram (ч. 10.7 ст. 5 ФЗ № 38-ФЗ, штрафы по ч. 1 ст. 14.3 КоАП РФ для обеих сторон). Воронка роста FinAl в РФ строится только на органике: экспертный контент, нейтральный навигационный закреп, внешние текстовые площадки (Хабр, VC.ru, Smart-Lab, Дзен) через полуавтоматические лонгриды. Telegram Ads, посевы Telega.in, ВП, бартер, розыгрыши и партнёрские промокоды в российской юрисдикции не используются; их допустимо рассматривать только при таргетинге зарубежной аудитории.

## Cloudflare Worker

Инструкция по деплою, привязке KV, Cron и `setWebhook` с `allowed_updates: ["callback_query", "chat_member", "my_chat_member"]` — в `cloudflare/final_moderation_worker/wrangler.toml` и `cloudflare/final_moderation_worker/README.md`.
