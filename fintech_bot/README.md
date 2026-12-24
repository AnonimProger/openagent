# FinAl Autopost

Автономная система автопостинга для FinTech и IT Telegram-канала **FinAl** (`@StonksFinAl`). Бот-публикатор: `@openfinalbot`.

## Как это работает

1. `collector.py` собирает свежие материалы из RSS, Google News RSS и публичных Telegram-каналов (`t.me/s/<username>`), дедуплицирует и ранжирует кандидатов.
2. `generate_post.py` просит LLM выбрать лучшую тему и написать пост в Telegram HTML. Поддерживаются OpenAI-совместимый API (OpenRouter или любой `LLM_BASE_URL`) и OpenCode CLI с цепочкой fallback-моделей. Выход с кодом `42` означает, что GitHub Actions должен повторить попытку на свежем раннере.
3. `cover_generator.py` рисует обложку 1200x675: модульную карточку (`card`) или AI-иллюстрацию (`ai_photo`) с откатом на карточку.
4. `publisher.py` чистит HTML, отправляет пост в Telegram, а в боевом режиме атомарно обновляет `state.json`.
5. `.github/workflows/fintech-autopost.yml` запускает пайплайн по расписанию (11:30 и 19:30 МСК) в три последовательных job (`attempt_1`..`attempt_3`).

## Секреты GitHub

Добавьте в `Settings -> Secrets and variables -> Actions`:

| Секрет | Назначение |
| --- | --- |
| `TG_BOT_TOKEN` | Токен бота-публикатора. Передаётся только в шаг `Publish to Telegram`. |
| `TG_CHANNEL_ID` | ID или username боевого канала; если пусто, используется `@StonksFinAl`. |
| `TG_TEST_CHANNEL_ID` | ID приватного тестового канала `FinAlTesting`. |
| `OPENROUTER_API_KEY` | Опционально: ключ OpenRouter для обхода бесплатных лимитов OpenCode. |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Опционально: любой OpenAI-совместимый API (например GitHub Models). Если ключ задан, сначала пробуется он, затем OpenCode CLI. |

Токены и приватный ID тестового канала не должны попадать в код, конфиг, логи или документацию. В workflow `TG_BOT_TOKEN` доступен только шагу публикации, а шаги сбора, генерации и обложек не получают Telegram-секретов.

## Настройка источников в `config.json`

- RSS: добавьте или удалите объект в `sources.rss` вида `{"url": "https://...", "name": "Название", "topic": "fintech|it|market"}`.
- Google News: редактируйте `sources.googleNewsQueries`: `{"query": "финтех банки ИИ", "hl": "ru", "gl": "RU", "ceid": "RU:ru", "topic": "fintech"}`. Запрос автоматически дополняется `when:2d`.
- Telegram: добавьте публичный канал с включённым веб-превью в `sources.telegramChannels`: `{"username": "имя_без_собаки", "topic": "fintech|it|market"}`.
- Лимиты дедупликации и хранения: блок `dedup` (`maxStoredUrls`, `maxStoredTopics`, `titleSimilarityThreshold`).
- Окно свежести: `lookbackHours` (по умолчанию 36 часов).

## Обложки

- `coverMode`: `"card"` (основной, минималистичная модульная карточка) или `"ai_photo"` (иллюстрация Pollinations с автоматическим откатом на карточку при ошибке).
- `coverTheme`: `"dark"` (фон `#111418`) или `"light"` (белый фон), акцент `#D9533F`.
- Свой кириллический шрифт можно положить в `fintech_bot/assets/fonts/` (Bold и Regular `.ttf`). Иначе используются DejaVu Sans / Liberation Sans на Linux и Segoe UI / Arial на Windows.

## Безопасная ручная проверка

1. Откройте `Actions -> FinAl Autopost -> Run workflow`.
2. Первый прогон: `target_channel = test`, `dry_run = true`. В artifact `final-preview-attempt-1` появятся `fintech_post.json` и `fintech_cover.png`, в логах шага публикации будет очищенный HTML и длина текста. Telegram и `state.json` не затрагиваются.
3. Второй прогон: `target_channel = test`, `dry_run = false`. Пост с префиксом `[TEST]` уйдёт в тестовый канал, `state.json` не изменится.
4. Только после успешной проверки запускайте `target_channel = main`. При расписании всегда используется боевой канал, а `state.json` обновляется только после ответа Telegram `"ok": true`.

## Локальный запуск

```bash
pip install -r fintech_bot/requirements.txt
python fintech_bot/collector.py
python fintech_bot/test_smoke.py
```

Переменные окружения для публикации: `TG_BOT_TOKEN`, `TARGET_CHANNEL` (`test`/`main`), `TG_TEST_CHANNEL_ID`, `TG_CHANNEL_ID`, `DRY_RUN` (`true`/`false`).
