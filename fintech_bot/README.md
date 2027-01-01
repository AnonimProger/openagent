# FinAl Autopost v3 + FinAl Studio

Автономная система автопостинга для FinTech и IT Telegram-канала **FinAl** (`@StonksFinAl`), точка отстройки **«Деньги × Архитектура»**. Бот-публикатор: `@openfinalbot`.

Управление каналом вынесено в **FinAl Studio** — App Shell-раздел сайта на Cloudflare Pages Functions и GitHub Actions, без дополнительных сервисов, KV или D1.

## Архитектура конвейера

1. **Сбор и кластеризация** — `collector.py` собирает RSS, Google News и публичные Telegram-каналы (как индикатор резонанса, не для рерайта), дедуплицирует и вызывает `clusterer.py`: кросс-языковая кластеризация по алиасам сущностей и TF-IDF косинусу, затем `SignalScore` (0–100).
   - `SignalScore < 50` — слот пропускается без вызова LLM (`should_post: false`).
   - `SignalScore >= 70` — флагманский режим (`deep_signal`, полный текст + живой график).
   - Компоненты: `S_cluster` (0–30), `S_source` (0–25), `S_quant` (0–20), `S_fit` (0–15), `S_novelty` (-30…+10).
   - `t.me/s/` разбирается с `allow_redirects=False`, пагинацией по `min(received_ids)` (`?before=...`), паузами и обработкой `HTTP 429`.
2. **Полный текст** — `extractor.py` (trafilatura с откатом на BeautifulSoup) извлекает 4–6 тыс. знаков первоисточников для топ-кластеров. Извлечённый текст — эталон для фактчекинга.
3. **Рыночные данные и визуал** — `enricher.py` подтягивает реальные ряды из бесплатных API: MOEX ISS, ЦБ РФ, FRED CSV, SEC EDGAR XBRL, CoinGecko Demo, Finnhub Free. **yfinance/Yahoo Finance не используется** (блокирует облачные IP, HTTP 429). `visual_router.py` выбирает формат: анимированный MP4-график (matplotlib + ffmpeg, 1280×720, 24 fps, 6 секунд + 1,5 секунды итогового кадра, `libx264 main 3.1 yuv420p crf23 g48`, `+faststart`, пустая AAC-дорожка, первый кадр с заголовком/осями/данными), PNG-график, KPI-карточку, чистый текст или нативный опрос, соблюдая антимонотонность (не более двух одинаковых форматов подряд). Обложки — 1200×675 PNG.
4. **Генерация и верификация** — `generate_post.py` (основной движок — OpenCode CLI; опциональные `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `ZAI_API_KEY`, `LLM_API_KEY` используются как OpenAI-совместимый fallback) получает кандидатов, кластеры, полный текст и рыночные данные. `verifier.py` до публикации проверяет каждое число (regex + нормализация единиц: `12,4 млрд -> 1.24e10`), ИИ-штампы, Markdown-артефакты, баланс HTML, лимит длины и наличие ссылки. Числа сверяются со всеми входами, которые разрешены модели: полным текстом/рыночными данными, кандидатами и кластерами из промпта; порядковые номера пунктов списка (`1.`, `2)`) не считаются фактами, поэтому нумерованные дайджесты не блокируются ложно. Для цифровых постов с `SignalScore >= 65` выполняется NLI Level 3 (`SUPPORTED` / `REFUTED` / `INSUFFICIENT_INFO`) другой моделью OpenCode; при недоступности — мягкая деградация `nli_skipped`. При ошибках — до 2 итераций самокоррекции (`maxCorrections: 2`), при повторном провале публикация отменяется. Перед самой отправкой `publish_gate.py` повторно блокирует `verifier_passed=false`, `verifier_report.passed=false` и `NLI_REFUTED` (если только в `verifier.failOpen=true` не разрешён явный fail-open с предупреждением); ручные посты без полей верификатора проходят. Выход с кодом `42` — сигнал workflow повторить попытку на свежем раннере.
5. **Очередь и планировщик** — `planner.py` подключён к `.github/workflows/final-planner.yml` (cron по некруглым минутам в UTC, concurrency `final-fintech-pipeline`, `ubuntu-24.04`). Приоритет имеют посты панели со статусом `queued` с наступившим слотом/`scheduled_at`: они публикуются без LLM (`mode=publish_queued`), даже если автопостинг выключен (`autopostEnabled=false`). В панели можно выбрать не только слот из контент-плана, но и произвольные дату и время (`datetime-local` → `scheduledFor`/`scheduled_at` в UTC): `control.py` и Pages Function создают для поста кастомный слот `YYYY-MM-DD:<itemId>` с `scheduled_msk` для отображения, а планировщик и `due_queue_items` сортируют готовые к публикации посты по фактическому времени срабатывания независимо от того, задано оно пресетом или вручную. Окно catch-up — 360 минут, ранний допуск — 20 минут, идемпотентность обеспечивается `state.json` (`slots`), анти-всплеск — не более 1 автопоста за 150 минут. Просроченные дольше окна, уже обработанные и неизвестные слоты без явного времени не публикуются; `control.action_tick` использует ту же классификацию, закрывает такие пункты очереди с понятной причиной и показывает ожидание/неизвестный слот в `queueState`/`queueReason`. Автоматическая генерация идёт по контент-плану (МСК): 08:45 / 13:00 / 19:00 в будни, опросы в среду 19:00 и субботу 12:00, дайджест в воскресенье 19:00.
6. **Память и самооптимизация** — `state.json` хранит `visualFormat`, `signalScore`, `verifier_passed`, статусы слотов, историю публикаций и очищенные от токенов диагностические сводки `diagnostics` (`last_publish`, `last_skip`, `action_tick`, счётчики). `panel_store.json` хранит `diagnostics` действий панели, `publishAttempts`, `lastError` и историю пунктов. `analytics_feedback.py` (Вс 19:17 UTC / 22:17 МСК) парсит `t.me/s/StonksFinAl`, считает ERR48/ERV/R-индекс и обновляет веса рубрик в `config.json` через EMA (`alpha=0.25`), шаг ±4 п.п., порог холодного старта ≥5 постов на рубрику и полы исследования из `analytics.bounds`. `longread_draft.py` (Пт 15:17 UTC / 18:17 МСК) готовит три платформенных черновика в `fintech_bot/longreads/YYYY-WW/`: `habr_dossier.md`, `smartlab_draft.md`, `vc_draft.md` — только для ручной редактуры.

## FinAl Studio (Cloudflare Pages Functions)

- **Вход**: `POST /api/final/auth` проверяет `ADMIN_SECRET` и выдаёт подписанную HMAC-SHA256 HttpOnly-cookie `final_session` (`Secure`, `SameSite=Lax`, 24 часа). Секрет подписи выводится из существующего `ADMIN_SECRET`, новые env не требуются. `GET /api/final/auth` возвращает `{authenticated}` без данных канала. До входа FinAl-экраны не рендерятся и не запрашивают данные.
- **Защита API**: все `/api/final/*`, кроме `auth`, без валидной сессии возвращают `401 Unauthorized`.
- **`GET /api/final/state`** отдаёт `summary`: посты с прозрачными статусами (`proposal`, `draft`, `queued`, `publishing`, `published`, `skipped`, `failed`), `decision_reason`, `signal_breakdown`, `verifier_report`, `lastError`, `publishAttempts`, `queueState`/`queueReason`, уровень актуальности (`actual` < 18 ч, `aging` 18–48 ч, `stale` > 48 ч или тема уже публиковалась) с русскими пояснениями, очередь, расписание слотов, историю и настройки. Карточки постов показывают причину, последнюю ошибку, число попыток, очередь, NLI-вердикт и ошибки верификатора; карточки слотов — обратный отсчёт до слота. Служебные `diagnostics` остаются в `state.json`/`panel_store.json` и не раскрывают секреты.
- **`POST /api/final/action`**: мгновенные действия (`refresh`, `create_manual`, `edit_item`, `queue_item`, `unqueue_item`, `skip_item`, `remove_item`, `reorder_item`, `update_settings`) выполняются прямо в Pages Function через GitHub Contents API (коммиты `[skip ci]`, retry при `409/422`). `create_manual`, `edit_item` и `queue_item` принимают `scheduledFor` (также `scheduled_at`) для произвольного времени публикации; повторное назначение из очереди доступно кнопкой «Перенести». Тяжёлые действия (`generate_proposals`, `ai_edit`, `regenerate_text`, `regenerate_cover`, `regenerate_video`, `publish_now`) запускают `workflow_dispatch` `final-control.yml` и возвращают `dispatched: true` + `request_id`. Генерация предложений поддерживает выбор количества 1/2/3/5/10/15/20/25 (до 25 за запуск); при выборе больше 10 интерфейс показывает предупреждение о времени и лимитах ИИ, а API возвращает `warnings`/`warning`. Перед публикацией `control.py` сверяется с `state.json`: повторный пост и слот, уже реально опубликованный другим постом, блокируются (пропущенный слот можно опубликовать вручную), а непрошедшая проверка качества переводит пункт в `failed` с `qualityGate`/`lastError` без запуска публикатора. Ручное редактирование текста/заголовка/рубрики/опроса сбрасывает устаревшие поля верификатора (и в `functions/api/final/action.js`, и в `control.py`), поэтому исправленный пост можно опубликовать. Постановка в очередь и перенос слота очищают устаревшие `queueState`/`queueReason`/`queueDeltaMinutes`, а постановка в очередь также сбрасывает `publishAttempts`, `lastError`, `lastErrorAt`, `errorType` и `qualityGate`; снятие с очереди и отклонение очищают очередь. Pages Function, как и `control.py`, проверяет лимит текста поста — не более 4096 видимых символов без HTML-разметки — и возвращает `400` при превышении.
- **`GET /api/final/runs`** отдаёт статусы запусков `final-control.yml` (по `request_id`).
- **Медиа**: `POST /api/final/media` (multipart или base64) загружает JPG/PNG/WEBP до 10 МБ и MP4/MOV/WEBM до 25 МБ в приватный draft release `final-media-vault`. MIME-тип должен входить в белый список (расширение учитывается только для `application/octet-stream`/пустого типа), поэтому файл с именем `photo.png` и типом `text/html` получает `415`, а в GitHub сохраняется только канонический разрешённый тип. `GET /api/final/media?asset_id=...` отдаёт файл с поддержкой `Range` для видео; старые ассеты с неразрешённым MIME принудительно отдаются как `application/octet-stream` с `Content-Disposition: attachment` и `nosniff`. Осиротевшие ассеты старше 14 дней чистятся автоматически; медиа хранится вне Git.
- **UI**: `index.html` — App Shell с hash-роутами `#/agent`, `#/final/overview`, `#/final/proposals`, `#/final/queue`, `#/final/composer`, `#/final/history`, `#/final/settings`; стили в `assets/app.css`, скрипты в `assets/panel.js`. Карточки постов показывают обрезанный до 340 символов фрагмент текста с кнопкой «Раскрыть текст» / «Свернуть текст»; полный текст хранится в `item.text`, а состояние раскрытия сохраняется при автообновлении панели. Тёмная (`#0d1117`) и светлая (`#f8fafc`) темы, акцент `#D9533F`. Редактор поддерживает Telegram-форматирование (`b/i/u/s/code/a/blockquote`), лимиты 1000 символов с медиа и 4096 без, drag-and-drop медиа, ИИ-ассистента и живое превью со строгим XSS-санитайзером (удаляются `on*`, `javascript:`, опасные теги). Блок `#ai-chat` доступен для правок при самоулучшении; в панели есть переключатель «Изменить систему», запускающий отдельную ветку, проверки, read-only ревью и merge в `main` только при успехе.

## Самоулучшение OpenAgent

- `.github/workflows/ai-agent.yml` запускается ежедневно по расписанию (`cron: 17 3 * * *`, UTC), по `repository_dispatch` и вручную через `workflow_dispatch` (`mode: chat|edit|self-improve`, `selfImprove: true`). Ежедневная задача просит агента найти и реализовать одно полезное безопасное улучшение.
- Задачи `edit` и `self-improve` выполняются в отдельной ветке `openagent/...`. Раннер `scripts/agent-runner.mjs` коммитит работу, запускает `scripts/verify-project.mjs` (`git diff --check`, `node --check` для `assets/`, `functions/`, `scripts/`, разбор JSON/YAML, полный набор unittest в `fintech_bot`), затем независимого read-only ревьюера (`OPENCODE_REVIEW_AGENT`, по умолчанию `plan`, режим проверки без права правок). При провале проверок или ревью выполняется до `SELF_IMPROVE_MAX_FIXES` раундов исправления.
- В `main` мержится и пушится только зелёная ветка после независимого `VERDICT: PASS`; красные изменения остаются на ветке, а в `main` публикуется отчёт об ошибке. Режим «Чат» всегда остаётся read-only и меняет только `last_reply.json` (без автопереключения в задачу по тексту сообщения). При недоступности или лимите модели раннер переключается на следующую модель из каталога; таймауты — не менее 600 с на реализацию и не менее 240 с на ревью.
- В `last_reply.json` попадают `selfImprove`, `branch` и `verification` (статус, чеки, вердикт ревьюера); агент и ревьюер не получают `GITHUB_TOKEN`, `GITHUB_PAT`, `ADMIN_SECRET` и Telegram-секреты.
- Синхронизация каталога `opencode_catalog.json` (`sync_models`, в том числе через тёплый раннер) выбирает `defaultModel` по ранжированию моделей без лишней смены (порог 8 баллов), заполняет упорядоченный `fallbackModels` и сохраняет `modelSelection`, а при неудачном сборе оставляет прежние модели и записывает ошибку в `lastSyncError`.
- `.github/workflows/agent-continuation.yml` каждые 15 минут проверяет ветки `openagent/*` с метаданными `.openagent/task.json`: упавшие задачи (`failed`/`error`/`timeout`) перезапускаются с задержкой 15 минут, зависшие (`running`/`dispatched` дольше 60 минут) — без ожидания, через `repository_dispatch` `opencode-edit` с `resumeBranch`. Лимиты — 3 продолжения и 12 суммарных попыток; ветки, уже слитые в `main`, удаляются, а `.openagent/task.json` исключается из merge-коммита, отчёта и диффа ревьюера. После успешного merge ветка `openagent/*` удаляется.

## Переменные окружения

### Cloudflare Pages (обязательные, уже существующие)

| Переменная | Назначение |
| --- | --- |
| `ADMIN_SECRET` | Пароль входа в FinAl Studio и секрет HMAC-SHA256 для cookie-сессии. |
| `GITHUB_PAT` | Доступ к GitHub Contents API, Releases API и Actions API. |
| `GITHUB_OWNER` | Владелец репозитория. |
| `GITHUB_REPO` | Имя репозитория. |
| `GITHUB_BRANCH` | Ветка (по умолчанию `main`). |

### GitHub Actions (секреты)

| Секрет | Назначение |
| --- | --- |
| `TG_BOT_TOKEN` | Токен бота-публикатора. Доступен **только** в шагах публикации и алертов. |
| `TG_CHANNEL_ID` | ID или username боевого канала; если пусто, используется `@StonksFinAl`. |
| `TG_TEST_CHANNEL_ID` | ID приватного тестового канала `FinAlTesting` (уведомления об ошибках). |
| `OPENROUTER_API_KEY`, `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Опционально: OpenAI-совместимый fallback, если OpenCode CLI недоступен. |
| `GROQ_API_KEY`, `GEMINI_API_KEY`, `ZAI_API_KEY` | Опционально: дополнительные OpenAI-совместимые провайдеры. |
| `COINGECKO_API_KEY`, `FINNHUB_API_KEY` | Опционально: рыночные данные CoinGecko Demo и Finnhub Free. |

Токены и приватный ID тестового канала не должны попадать в код, конфиг, логи, документацию или Pages Functions. `TG_BOT_TOKEN` никогда не передаётся в сбор, генерацию, LLM, аналитику и `final-control.yml`-джоб `control`.

## Расписание

- `final-planner.yml` — `ubuntu-24.04`, cron `17 5 * * 1-5`, `43 9 * * 1-5`, `13 16 * * 2,3,4`, `43 15 * * 0,1,5`, `43 8 * * 6`, `23 */2 * * *`; concurrency `final-fintech-pipeline`; уведомления `if: failure()` в `TG_TEST_CHANNEL_ID`.
- `final-control.yml` — только `workflow_dispatch`, без `schedule`; preflight → control (без Telegram-секретов) или publish (Telegram-секреты только здесь); коммит только `state.json` и `panel_store.json` с `[skip ci]`.
- `final-analytics.yml` — `ubuntu-24.04`, cron `17 19 * * 0` (Вс 22:17 МСК), без Telegram-секретов.
- `final-longread.yml` — `ubuntu-24.04`, cron `17 15 * * 5` (Пт 18:17 МСК).
- `fintech-autopost.yml` не изменялся в рамках переноса FinAl Studio; его прежние cron-запуски завершаются без сбора и публикации, ручной `workflow_dispatch` продолжает работать.

## Настройка `config.json`

- `signals` — `minSignalScore` (50), `flagshipScore` (70), параметры кластеризации и веса `SignalScore`.
- `visual` — антимонотонность и параметры видео (24 fps, 6 сек, 1,5 сек итог, 1280×720).
- `verifier` — `maxCorrections: 2`, `failOpen: false`.
- `analytics` — `alpha`, `maxStepPp`, `minPostsPerRubric`, `bounds`.
- `contentPlan` — ритм 10–12 постов + 2 опроса + дайджест, пиковые слоты МСК и месячные фокусы.
- `externalFunnels` — разрешённые площадки и запрещённые в РФ с 01.01.2027 инструменты.
- `sources` — RSS, Google News-запросы, Telegram-каналы только как индикатор резонанса (`telegramSignalOnly`).

Настройки автопостинга из FinAl Studio (`autopostEnabled`, `autoPublishMinutes`, `autoCancelMinutes`, `highlightThreshold`) сохраняются в `fintech_bot/panel_store.json` (`settings`).

## Безопасная ручная проверка

1. `Actions → FinAl Planner Autopost → Run workflow` (или `FinAl Panel Control` для ручного действия панели).
2. `target_channel = test`, `dry_run = true`: artifact `final-planner-preview` с `fintech_post.json`, обложкой/видео и `final_plan.json`; в логах — слот, `signal_score`, `verifier_passed`, `quality_gate`, `visual_format`.
3. `target_channel = test`, `dry_run = false`: пост с `[TEST]` уйдёт в тестовый канал, `state.json` не изменится.
4. Только затем `target_channel = main`.

## Локальный запуск и тесты

```bash
pip install -r fintech_bot/requirements.txt
python fintech_bot/collector.py
python -X utf8 -m unittest discover -s fintech_bot -p "test_*.py"
node --check assets/panel.js
node --check scripts/agent-runner.mjs
node --check scripts/agent-continuation.mjs
node --check scripts/self-improve-lib.mjs
node --check scripts/verify-project.mjs
node --check functions/api/final/_shared.js
node scripts/verify-project.mjs --base HEAD~1
```

`scripts/verify-project.mjs` запускает unittest в очищенном окружении: переменные `GITHUB_*` и флаги пайплайна (`FINAL_SCHEDULE_CONTROL`, `FINAL_SLOT_KIND`, `FINAL_SIGNAL_GATE_BYPASS`) не передаются, поэтому проверка не зависит от триггера workflow (`schedule`, `workflow_dispatch` и т. п.). Тесты, проверяющие legacy-расписание или обход SignalScore-гейта, сами задают нужные переменные через `mock.patch.dict`.

Отдельные стадии можно запускать вручную:

```bash
python fintech_bot/clusterer.py --candidates /tmp/fintech_candidates.json --state fintech_bot/state.json
python fintech_bot/extractor.py --candidates /tmp/fintech_candidates.json
python fintech_bot/enricher.py --candidates /tmp/fintech_candidates.json
python fintech_bot/verifier.py --post /tmp/fintech_post.json --sources /tmp/fintech_sources.json
python fintech_bot/analytics_feedback.py --dry-run
python fintech_bot/longread_draft.py --dry-run
python fintech_bot/control.py --preflight --action refresh
```

Переменные окружения публикации: `TG_BOT_TOKEN`, `TARGET_CHANNEL` (`test`/`main`), `TG_TEST_CHANNEL_ID`, `TG_CHANNEL_ID`, `DRY_RUN` (`true`/`false`).

## Правовой контур 2027

С 1 января 2027 года в РФ запрещена реклама в Telegram (ч. 10.7 ст. 5 ФЗ № 38-ФЗ, штрафы по ч. 1 ст. 14.3 КоАП РФ для обеих сторон). Воронка роста FinAl в РФ строится только на органике: экспертный контент, нейтральный навигационный закреп, внешние текстовые площадки (Хабр, VC.ru, Smart-Lab, Дзен) через полуавтоматические лонгриды. Telegram Ads, посевы Telega.in, ВП, бартер, розыгрыши и партнёрские промокоды в российской юрисдикции не используются; их допустимо рассматривать только при таргетинге зарубежной аудитории.
