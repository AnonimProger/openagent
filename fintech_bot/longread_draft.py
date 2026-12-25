#!/usr/bin/env python3
"""Weekly external-funnel longread draft builder for FinAl.

Selects the strongest deep_signal post of the current ISO week, collects
facts, market-series tables and produces a hand-edited draft for Habr,
VC.ru and Smart-Lab in fintech_bot/longreads/YYYY-WW.md.

Nothing is published automatically: the draft requires 15-20 minutes of
human editing (and human editorial policy on Habr anti-AI rules).
"""

from __future__ import annotations

import argparse
import json
import logging
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

log = logging.getLogger("fintech.longread")

CTA_PLACEHOLDER = "https://t.me/StonksFinAl"


def iso_week_label(dt: datetime) -> str:
    year, week, _ = dt.isocalendar()
    return f"{year}-W{week:02d}"


def week_bounds(now: datetime) -> Tuple[datetime, datetime]:
    start = now - timedelta(days=now.weekday())
    start = start.replace(hour=0, minute=0, second=0, microsecond=0)
    return start, start + timedelta(days=7)


def select_anchor_post(
    state: Dict[str, Any],
    analytics: Optional[Dict[str, Any]],
    now: Optional[datetime] = None,
) -> Optional[Dict[str, Any]]:
    now = now or datetime.now(timezone.utc)
    start, end = week_bounds(now)
    posts = state.get("publishedPosts") or []
    candidates: List[Tuple[float, Dict[str, Any]]] = []
    analytics_by_post = {}
    if analytics:
        for row in analytics.get("posts") or []:
            if row.get("rubric") == "deep_signal":
                analytics_by_post[int(row.get("post_id") or 0)] = row
    for post in posts:
        raw_date = post.get("date")
        if not raw_date:
            continue
        try:
            dt = datetime.fromisoformat(str(raw_date).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        # allow 3 days back to catch Sunday evening post of previous ISO week
        if not (start - timedelta(days=3) <= dt < end):
            continue
        is_deep = post.get("rubric") == "deep_signal"
        score = 2.0 if is_deep else 0.5
        if post.get("verifier_passed") is not False:
            score += 0.2
        candidates.append((score, post))
    if not candidates:
        # fallback: latest deep_signal in state
        deep_posts = [p for p in posts if p.get("rubric") == "deep_signal"]
        return deep_posts[-1] if deep_posts else (posts[-1] if posts else None)
    candidates.sort(key=lambda item: (item[0], str(item[1].get("date") or "")), reverse=True)
    return candidates[0][1]


def build_headlines(post: Dict[str, Any]) -> List[Dict[str, str]]:
    headline = str(post.get("headline") or post.get("topic_fingerprint") or "Разбор недели").strip()
    fingerprint = str(post.get("topic_fingerprint") or headline).strip()
    return [
        {
            "platform": "Habr",
            "angle": "архитектура и инженерная механика",
            "headline": f"Как устроено «{fingerprint}» под капотом: разбор архитектуры и кода",
        },
        {
            "platform": "Habr",
            "angle": "цифры и бенчмарк",
            "headline": f"{fingerprint}: что показывают реальные метрики и где узкое место",
        },
        {
            "platform": "VC.ru",
            "angle": "бизнес и деньги",
            "headline": f"{headline}: кто зарабатывает и кто платит по счетам",
        },
        {
            "platform": "VC.ru",
            "angle": "юнит-экономика",
            "headline": f"Экономика «{fingerprint}»: маржа, CapEx и скрытая стоимость роста",
        },
        {
            "platform": "Smart-Lab",
            "angle": "рынок и тикеры",
            "headline": f"{headline}: что это значит для инвесторов и портфеля",
        },
    ]


def _shared_context(
    post: Dict[str, Any],
    config: Dict[str, Any],
    enrichment: Optional[Dict[str, Any]],
    analytics: Optional[Dict[str, Any]],
    now: datetime,
) -> Dict[str, Any]:
    week = iso_week_label(now)
    handle = str(config.get("channelHandle") or "@StonksFinAl")
    facts = [str(f) for f in (post.get("facts") or [])]
    if not facts:
        facts = [
            f"Тезис: {post.get('topic_fingerprint') or post.get('headline') or '—'}",
            "Цифры: сверить с исходным постом и полным текстом extractor.py перед публикацией.",
        ]
    series = (enrichment or {}).get("series") or []
    urls = post.get("urls") or []
    return {
        "week": week,
        "handle": handle,
        "headline": str(post.get("headline") or post.get("topic_fingerprint") or "Разбор недели"),
        "fingerprint": str(post.get("topic_fingerprint") or post.get("headline") or "Разбор недели"),
        "rubric": str(post.get("rubric") or ""),
        "date": str(post.get("date") or ""),
        "urls": urls,
        "facts": facts,
        "series": series,
        "analytics": analytics or {},
    }


def build_platform_drafts(
    post: Dict[str, Any],
    config: Dict[str, Any],
    enrichment: Optional[Dict[str, Any]] = None,
    analytics: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> Dict[str, str]:
    """Return the three platform-specific longread drafts keyed by file name."""
    now = now or datetime.now(timezone.utc)
    ctx = _shared_context(post, config, enrichment, analytics, now)
    week = ctx["week"]
    title = ctx["headline"]
    fingerprint = ctx["fingerprint"]
    facts = "\n".join(f"- {fact}" for fact in ctx["facts"])
    urls = ", ".join(ctx["urls"]) or "см. state.json"
    series_rows: List[str] = []
    for item in ctx["series"]:
        labels = item.get("labels") or []
        values = item.get("values") or []
        series_rows.append(f"### {item.get('title')} ({item.get('source')}:{item.get('symbol')})")
        series_rows.append("")
        series_rows.append("| Дата | Значение |")
        series_rows.append("| --- | --- |")
        for label, value in zip(labels, values):
            series_rows.append(f"| {label} | {value} |")
        series_rows.append("")
    series_block = "\n".join(series_rows) or "- Рыночный ряд не приложен: добавьте таблицу из MOEX ISS / FRED / SEC EDGAR."
    footer = (
        f"- CTA: {CTA_PLACEHOLDER}\n"
        f"- Уникальная invite-ссылка для {week}: создать через @openfinalbot createChatInviteLink."
    )

    habr = "\n".join(
        [
            f"# Habr dossier — {week}",
            "",
            "> Полуфабрикат для ручной редактуры (15–20 минут). Не публикуется автоматически.",
            "",
            f"- Тема: {fingerprint}",
            f"- Рубрика: `{ctx['rubric']}`",
            f"- URL источника: {urls}",
            "",
            "## Заголовки (A/B)",
            "",
            f"1. Как устроено «{fingerprint}» под капотом: разбор архитектуры и кода",
            f"2. {fingerprint}: что показывают реальные метрики и где узкое место",
            "",
            "## Проверенные факты и цифры",
            "",
            facts,
            "",
            "## Рыночные данные",
            "",
            series_block,
            "",
            "## Технический черновик",
            "",
            "### 1. Аномалия в цифрах",
            "Конкретная дельта или факт из первоисточника (цифра в первом предложении).",
            "",
            "### 2. Как это устроено под капотом",
            "Механика: кто платит, откуда маржа, где узкое место архитектуры.",
            "",
            "### 3. Мини-пример на Python",
            "```python",
            "def unit_margin(revenue: float, cost: float) -> float:",
            "    return (revenue - cost) / revenue if revenue else 0.0",
            "```",
            "",
            "## Чек-лист Хабра",
            "",
            "- [ ] Пройти Песочницу и проверить форматирование.",
            "- [ ] Все цифры сверены с первоисточником.",
            "- [ ] Без рекламных пачек ссылок и обещаний доходности.",
            "",
            footer,
            "",
        ]
    )

    vc = "\n".join(
        [
            f"# VC.ru draft — {week}",
            "",
            "> Полуфабрикат для ручной редактуры. Не публикуется автоматически.",
            "",
            f"- Тема: {title}",
            f"- URL источника: {urls}",
            "",
            "## Заголовки",
            "",
            f"1. {title}: кто зарабатывает и кто платит по счетам",
            f"2. Экономика «{fingerprint}»: маржа, CapEx и скрытая стоимость роста",
            "",
            "## Факты и цифры",
            "",
            facts,
            "",
            "## Бизнес-черновик",
            "",
            "### 1. Что произошло на рынке",
            "Коротко: событие, участники, деньги.",
            "",
            "### 2. Кто зарабатывает",
            "Юнит-экономика и распределение выручки между игроками.",
            "",
            "### 3. Что это значит для рынка",
            "Три прикладных следствия без обещаний доходности.",
            "",
            "## Чек-лист VC.ru",
            "",
            "- [ ] Убран кликбейт и канцелярит.",
            "- [ ] Проверено отсутствие обещаний доходности.",
            "- [ ] Все цифры сверены с первоисточником.",
            "",
            footer,
            "",
        ]
    )

    smartlab = "\n".join(
        [
            f"# Smart-Lab draft — {week}",
            "",
            "> Полуфабрикат для ручной редактуры. Не является инвестиционной рекомендацией.",
            "",
            f"- Тема: {title}",
            f"- Рубрика: `{ctx['rubric']}`",
            f"- URL источника: {urls}",
            "",
            "## Заголовок",
            "",
            f"{title}: что это значит для инвесторов и портфеля",
            "",
            "## Факты и цифры",
            "",
            facts,
            "",
            "## Рыночные данные",
            "",
            series_block,
            "",
            "## Инвестиционный разбор",
            "",
            "### 1. Влияние на сектор и тикеры",
            "Перечислить затронутые компании и характер влияния.",
            "",
            "### 2. Что смотреть в отчётности",
            "Метрики, ставки и риски следующего квартала.",
            "",
            "### 3. Дисклеймер",
            "Не инвестиционная рекомендация. Проверяйте цифры по первоисточникам.",
            "",
            footer,
            "",
        ]
    )

    return {
        "habr_dossier.md": habr,
        "smartlab_draft.md": smartlab,
        "vc_draft.md": vc,
    }


def build_draft(
    post: Dict[str, Any],
    config: Dict[str, Any],
    enrichment: Optional[Dict[str, Any]] = None,
    analytics: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> str:
    drafts = build_platform_drafts(post, config, enrichment, analytics, now)
    now = now or datetime.now(timezone.utc)
    week = iso_week_label(now)
    headlines = build_headlines(post)
    handle = str(config.get("channelHandle") or "@StonksFinAl")
    lines: List[str] = []
    lines.append(f"# FinAl longread draft {week}")
    lines.append("")
    lines.append("> Полуфабрикат для ручной редактуры (15–20 минут). Не публикуется автоматически.")
    lines.append("")
    lines.append(f"- Канал: {handle}")
    lines.append(f"- Якорный пост: {post.get('date', '')} / рубрика `{post.get('rubric', '')}`")
    lines.append(f"- Тема: {post.get('headline') or post.get('topic_fingerprint') or ''}")
    lines.append(f"- URL источника: {', '.join(post.get('urls') or []) or 'см. state.json'}")
    if analytics and analytics.get("posts"):
        related = [r for r in analytics["posts"] if r.get("rubric") == "deep_signal"]
        if related:
            best = max(related, key=lambda r: float(r.get("R") or 0))
            lines.append(f"- Лучший deep_signal по индексу R: post_id={best.get('post_id')}, R={float(best.get('R') or 0):.2f}")
    lines.append("")
    lines.append("## 5 заголовков (A/B-тест)")
    lines.append("")
    for index, item in enumerate(headlines, 1):
        lines.append(f"{index}. **{item['platform']}** ({item['angle']}): {item['headline']}")
    lines.append("")
    lines.append("## Проверенные факты и цифры (только из первоисточника)")
    lines.append("")
    facts = post.get("facts") or []
    if facts:
        for fact in facts:
            lines.append(f"- {fact}")
    else:
        lines.append(f"- Тезис: {post.get('topic_fingerprint') or post.get('headline') or '—'}")
        lines.append("- Цифры: сверить с исходным постом и полным текстом extractor.py перед публикацией.")
    lines.append("")
    lines.append("## Рыночные данные (enricher.py)")
    lines.append("")
    series = (enrichment or {}).get("series") or []
    if series:
        for item in series:
            labels = item.get("labels") or []
            values = item.get("values") or []
            lines.append(f"### {item.get('title')} ({item.get('source')}:{item.get('symbol')})")
            lines.append("")
            lines.append("| Дата | Значение |")
            lines.append("| --- | --- |")
            for label, value in zip(labels, values):
                lines.append(f"| {label} | {value} |")
            lines.append("")
        facts_map = (enrichment or {}).get("facts") or {}
        if facts_map:
            lines.append("Курсы/котировки: " + ", ".join(f"{k}={v}" for k, v in facts_map.items()))
            lines.append("")
        lines.append(f"График высокого разрешения: `fintech_cover.png` / `fintech_cover.mp4` из артефакта запуска.")
    else:
        lines.append("- Рыночный ряд не приложен: добавьте таблицу из MOEX ISS / FRED / SEC EDGAR.")
    lines.append("")
    lines.append("## Черновик лонгрида (4 000–6 000 знаков после редактуры)")
    lines.append("")
    lines.append("### 1. Аномалия в цифрах")
    lines.append("Один абзац: конкретная дельта, факт или парадокс из первоисточника (цифра в первом предложении).")
    lines.append("")
    lines.append("### 2. Как это устроено под капотом")
    lines.append("Разбор механики: кто платит, откуда берётся маржа, где узкое место архитектуры.")
    lines.append("")
    lines.append("### 3. Что это значит для рынка и разработчиков")
    lines.append("Прикладной вывод: 3 следствия для инвесторов, продактов и инженеров.")
    lines.append("")
    lines.append("### 4. Мини-пример на Python (для Хабра)")
    lines.append("```python")
    lines.append("# Пример: пересчёт юнит-экономики/нагрузки по реальным данным из enricher.py")
    lines.append("def unit_margin(revenue: float, cost: float) -> float:")
    lines.append("    return (revenue - cost) / revenue if revenue else 0.0")
    lines.append("```")
    lines.append("")
    lines.append("## Площадки и адаптация")
    lines.append("")
    lines.append("- **Хабр**: инженерная архитектура, код, бенчмарки; пройти Песочницу, без рекламных пачек ссылок.")
    lines.append("- **VC.ru**: бизнес-результат, деньги, рынок; без кликбейта и обещаний доходности.")
    lines.append("- **Smart-Lab**: цифры, тикеры, дивиденды/отчётность; дисклеймер «не инвестиционная рекомендация».")
    lines.append("")
    lines.append("## Приглашение (уникальная ссылка на кампанию)")
    lines.append("")
    lines.append(f"- CTA: {CTA_PLACEHOLDER}")
    lines.append(f"- Уникальная invite-ссылка для {week}: сгенерировать через @openfinalbot createChatInviteLink с name=`{week.lower()}_habr` / `_vc` / `_smartlab`.")
    lines.append("")
    lines.append("## Чек-лист ручной редактуры")
    lines.append("")
    lines.append("- [ ] Все цифры сверены с первоисточником (никаких выдуманных чисел).")
    lines.append("- [ ] Убраны ИИ-штампы и канцелярит, добавлен живой авторский вывод.")
    lines.append("- [ ] На Хабре заголовок протестирован A/B (замена при < 25 просмотров за 2 минуты на интервале).")
    lines.append("- [ ] Проверено отсутствие запрещённой рекламы и обещаний доходности.")
    lines.append("")
    return "\n".join(lines)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Build weekly FinAl longread draft")
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--analytics", default=str(script_dir / "analytics_report.json"))
    parser.add_argument("--enrichment", default="")
    parser.add_argument("--post", default="", help="Optional explicit post JSON with headline/topic_fingerprint")
    parser.add_argument("--output-dir", default=str(script_dir / "longreads"))
    parser.add_argument("--now", default="", help="ISO datetime override for tests")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    state = json.loads(Path(args.state).read_text(encoding="utf-8")) if Path(args.state).exists() else {}
    config = json.loads(Path(args.config).read_text(encoding="utf-8")) if Path(args.config).exists() else {}
    analytics = None
    if args.analytics and Path(args.analytics).exists():
        try:
            analytics = json.loads(Path(args.analytics).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            analytics = None
    enrichment = None
    if args.enrichment and Path(args.enrichment).exists():
        try:
            enrichment = json.loads(Path(args.enrichment).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            enrichment = None
    now = datetime.fromisoformat(args.now.replace("Z", "+00:00")) if args.now else datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)

    if args.post and Path(args.post).exists():
        post = json.loads(Path(args.post).read_text(encoding="utf-8"))
    else:
        post = select_anchor_post(state, analytics, now)
    if not post:
        log.warning("No posts in state.json, nothing to draft")
        return 0
    drafts = build_platform_drafts(post, config, enrichment, analytics, now)
    week = iso_week_label(now)
    output_dir = Path(args.output_dir)
    if args.dry_run:
        for name, content in drafts.items():
            print(f"===== {name} =====")
            print(content)
        return 0
    week_dir = output_dir / week
    week_dir.mkdir(parents=True, exist_ok=True)
    for name, content in drafts.items():
        output_path = week_dir / name
        output_path.write_text(content, encoding="utf-8")
        log.info("Longread draft saved to %s (%d chars)", output_path, len(content))
    return 0


if __name__ == "__main__":
    sys.exit(main())
