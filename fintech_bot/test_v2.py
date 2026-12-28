#!/usr/bin/env python3
"""Offline tests for FinAl v2 modules (no network, no Telegram calls)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BOT_DIR = ROOT / "fintech_bot"
sys.path.insert(0, str(BOT_DIR))

import analytics_feedback  # noqa: E402
import clusterer  # noqa: E402
import collector  # noqa: E402
import enricher  # noqa: E402
import longread_draft  # noqa: E402
import verifier  # noqa: E402
import visual_router  # noqa: E402
import generate_post  # noqa: E402
import planner  # noqa: E402


def load_config():
    return json.loads((BOT_DIR / "config.json").read_text(encoding="utf-8"))


class ClustererTests(unittest.TestCase):
    def test_same_event_clusters_and_aliases(self):
        candidates = [
            {
                "title": "ЦБ РФ сохранил ключевую ставку на уровне 14%",
                "summary": "Банк России 24 декабря 2026 года сохранил ключевую ставку 14,00% годовых.",
                "url": "https://cbr.ru/press/1",
                "source": "ЦБ РФ пресс-релизы",
                "source_type": "rss",
                "topic": "fintech",
                "published_at": "2026-12-24T10:00:00+00:00",
                "score": 0,
            },
            {
                "title": "Bank of Russia keeps key rate at 14 percent",
                "summary": "CBR Board of Directors decided to keep the key rate at 14.00% per annum.",
                "url": "https://example.com/cbr-rate",
                "source": "Finextra",
                "source_type": "rss",
                "topic": "fintech",
                "published_at": "2026-12-24T11:00:00+00:00",
            },
            {
                "title": "OpenAI выпустила новую модель GPT-5 для разработчиков",
                "summary": "Компания OpenAI анонсировала релиз модели GPT-5 с новым API для разработчиков.",
                "url": "https://openai.com/news/gpt5",
                "source": "OpenAI News",
                "source_type": "rss",
                "topic": "it",
                "published_at": "2026-12-24T12:00:00+00:00",
            },
        ]
        clusters = clusterer.rank_clusters(candidates)
        self.assertEqual(len(clusters), 2)
        cbr_cluster = next(c for c in clusters if "14" in c["title"] or "rate" in c["title"].lower() or "ставку" in c["title"].lower())
        self.assertEqual(cbr_cluster["source_count"], 2)
        self.assertIn("cbr", cbr_cluster["entities"])
        self.assertGreaterEqual(cbr_cluster["signal_score"], 50)

    def test_signal_score_components_and_repeat_penalty(self):
        cluster = {
            "title": "OpenAI GPT-5: выручка 12 млрд и CapEx 40 млрд",
            "combined_text": "OpenAI GPT-5 выручка 12 млрд долларов, CapEx 40 млрд, 35% роста, 2026 год",
            "summary": "OpenAI",
            "source_count": 3,
            "sources": ["OpenAI News", "TechCrunch", "Hacker News"],
            "urls": ["https://openai.com/news/1", "https://techcrunch.com/1", "https://news.ycombinator.com/1"],
            "entities": ["openai"],
            "items": [
                {"url": "https://openai.com/news/1", "source_type": "rss", "source": "OpenAI News"},
                {"url": "https://techcrunch.com/1", "source_type": "rss", "source": "TechCrunch"},
            ],
        }
        score = clusterer.compute_signal_score(cluster)
        self.assertEqual(score["S_cluster"], 30)
        self.assertEqual(score["S_source"], 25)
        self.assertEqual(score["S_quant"], 20)
        self.assertEqual(score["S_fit"], 15)
        self.assertEqual(score["S_novelty"], 10)
        self.assertEqual(score["total"], 100)

        recent = [{"headline": "OpenAI GPT-5: выручка 12 млрд и CapEx 40 млрд", "topic_fingerprint": "OpenAI GPT-5 выручка 12 млрд CapEx 40 млрд"}]
        repeat = clusterer.compute_signal_score(cluster, recent_topics=recent)
        self.assertEqual(repeat["S_novelty"], -30)
        self.assertLess(repeat["total"], 80)

    def test_telegram_only_source_capped(self):
        cluster = {
            "title": "Слух из телеграма",
            "combined_text": "Какой-то слух без цифр",
            "source_count": 1,
            "sources": ["@banksta"],
            "urls": ["https://t.me/banksta/1"],
            "entities": [],
            "items": [{"url": "https://t.me/banksta/1", "source_type": "telegram", "source": "@banksta"}],
        }
        score = clusterer.compute_signal_score(cluster)
        self.assertEqual(score["S_source"], 5)
        self.assertEqual(score["S_quant"], 0)
        self.assertLess(score["total"], 50)

    def test_minimal_telegram_only_never_passes_gate(self):
        candidates = [
            {"title": "Слух", "summary": "Что-то случилось", "url": "https://t.me/banksta/1", "source": "@banksta", "source_type": "telegram", "topic": "it"},
        ]
        annotated, clusters, passed = clusterer.enrich_candidates(candidates, [], load_config())
        self.assertFalse(passed)
        self.assertEqual(len(clusters), 1)
        self.assertLess(annotated[0]["signal_score"], 50)


class VerifierTests(unittest.TestCase):
    def setUp(self):
        self.source = "Банк России сохранил ключевую ставку на уровне 14,00% годовых. Выручка выросла до 12,4 млрд рублей. Всего 3 квартала подряд."

    def test_normalize_units(self):
        a = verifier.normalize_number("12,4", "млрд")
        self.assertAlmostEqual(a["value"], 12.4e9)
        b = verifier.normalize_number("12 400", "млн")
        self.assertAlmostEqual(b["value"], 12.4e9)
        c = verifier.normalize_number("14,00", "%")
        self.assertAlmostEqual(c["value"], 14.0)
        self.assertTrue(c["percent"])

    def test_grounded_post_passes(self):
        post = {
            "should_post": True,
            "rubric": "market_fintech",
            "source_urls": ["https://cbr.ru/press/1"],
            "post_html": '<b>Ставка 14%</b>\n\nЦБ сохранил ключевую ставку на уровне 14,00% годовых. Выручка выросла до 12,4 млрд рублей.\n\n<a href="https://cbr.ru/press/1">Источник</a> #Финтех @StonksFinAl',
            "cover": {
                "headline": "Ставка 14%",
                "subheadline": "ЦБ сохранил ставку",
                "kpis": [{"value": "14,00%", "label": "ключевая ставка"}],
                "chart": {"enabled": False, "title": "", "labels": [], "values": []},
            },
        }
        result = verifier.verify_post(post, self.source, None, load_config())
        self.assertTrue(result["passed"], result["errors"])

    def test_ungrounded_number_blocks(self):
        post = {
            "should_post": True,
            "rubric": "market_fintech",
            "source_urls": ["https://cbr.ru/press/1"],
            "post_html": '<b>Ставка 14%</b>\n\nЦБ сохранил ставку 14,00%, а выручка выросла до 99,9 млрд рублей.\n\n<a href="https://cbr.ru/press/1">Источник</a>',
            "cover": {"headline": "Ставка", "subheadline": "", "kpis": [], "chart": {"enabled": False, "title": "", "labels": [], "values": []}},
        }
        result = verifier.verify_post(post, self.source, None, load_config())
        self.assertFalse(result["passed"])
        codes = [e["code"] for e in result["errors"]]
        self.assertIn("UNGROUNDED_NUMBER", codes)

    def test_numbered_list_markers_are_not_factual_numbers(self):
        values = [
            item["value"]
            for item in verifier.extract_numbers("<p>1. Ставка 14%</p><p>2. Выручка 12,4 млрд</p>")
        ]
        self.assertEqual(values, [14.0, 12.4e9])

        post = {
            "should_post": True,
            "rubric": "weekly_digest",
            "source_urls": ["https://cbr.ru/press/1"],
            "post_html": (
                "<b>ДАЙДЖЕСТ НЕДЕЛИ</b>\n\n"
                "1. Банк России сохранил ключевую ставку на уровне 14,00% годовых.\n"
                "2. Выручка компаний выросла до 12,4 млрд рублей за квартал.\n"
                "3. Подробности и новые решения регулятора читайте в полном разборе недели.\n\n"
                '<a href="https://cbr.ru/press/1">Источник</a> #Финтех @StonksFinAl'
            ),
            "cover": {
                "headline": "Дайджест недели",
                "subheadline": "",
                "kpis": [],
                "chart": {"enabled": False, "title": "", "labels": [], "values": []},
            },
        }
        result = verifier.verify_post(post, self.source, None, load_config())
        self.assertTrue(result["passed"], result["errors"])
        self.assertEqual(result["grounding"]["checked"], 2)

        fabricated = dict(post)
        fabricated["post_html"] = post["post_html"].replace("12,4 млрд", "99,9 млрд")
        failed = verifier.verify_post(fabricated, self.source, None, load_config())
        self.assertFalse(failed["passed"])
        self.assertIn("UNGROUNDED_NUMBER", [e["code"] for e in failed["errors"]])

    def test_generation_grounds_numbers_from_prompt_candidates(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidates = root / "candidates.json"
            output = root / "post.json"
            candidates.write_text(
                json.dumps(
                    {
                        "candidates": [
                            {
                                "title": "ЦБ сохранил ставку на уровне 14%",
                                "summary": "Банк России сохранил ключевую ставку 14% годовых.",
                                "url": "https://cbr.ru/press/1",
                                "source": "ЦБ РФ пресс-релизы",
                                "source_type": "rss",
                                "topic": "fintech",
                            }
                        ],
                        "clusters": [],
                        "maxSignalScore": 80,
                        "signalGatePassed": True,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            generated = {
                "should_post": True,
                "rubric": "weekly_digest",
                "rubric_label": "ДАЙДЖЕСТ",
                "topic_fingerprint": "Дайджест недели",
                "source_urls": ["https://cbr.ru/press/1"],
                "post_html": (
                    "<b>ДАЙДЖЕСТ НЕДЕЛИ</b>\n\n"
                    "1. Банк России сохранил ключевую ставку на уровне 14,00% годовых и подтвердил курс на сдерживание инфляции.\n"
                    "2. Игроки рынка ждут новых решений регулятора и готовятся к пересмотру ставок по кредитам и депозитам.\n"
                    "3. Подробности недели читайте в карточках и в полном разборе.\n\n"
                    '<a href="https://cbr.ru/press/1">Источник</a> #Финтех @StonksFinAl'
                ),
                "cover": {
                    "headline": "Дайджест недели",
                    "subheadline": "",
                    "kpis": [],
                    "chart": {"enabled": False, "title": "", "labels": [], "values": []},
                    "image_prompt_en": "",
                },
            }
            argv = [
                "generate_post.py",
                "--candidates",
                str(candidates),
                "--output",
                str(output),
                "--config",
                str(BOT_DIR / "config.json"),
                "--state",
                str(root / "state.json"),
                "--offline-context",
            ]
            with mock.patch.dict(
                "os.environ",
                {"GITHUB_EVENT_NAME": "workflow_dispatch", "FINAL_SLOT_KIND": "digest"},
                clear=True,
            ), mock.patch.object(sys, "argv", argv), mock.patch.object(
                generate_post,
                "generate_with_backend",
                return_value=(generated, "opencode/test", ""),
            ):
                code = generate_post.main()
            self.assertEqual(code, 0)
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertTrue(payload.get("should_post"), payload)
            self.assertTrue(payload.get("verifier_passed"))
            self.assertEqual(payload.get("verifier_report", {}).get("errors"), [])

    def test_slop_and_markdown_blocked(self):
        post = {
            "should_post": True,
            "rubric": "it_hype",
            "source_urls": ["https://example.com"],
            "post_html": "<b>Заголовок</b>\n\nВ современном мире **GPT-5** играет ключевую роль, ставка 14%.\n\n<a href=\"https://example.com\">Источник</a>",
            "cover": {"headline": "Заголовок", "subheadline": "", "kpis": [], "chart": {"enabled": False, "title": "", "labels": [], "values": []}},
        }
        result = verifier.verify_post(post, self.source, None, load_config())
        codes = [e["code"] for e in result["errors"]]
        self.assertIn("SLOP_PHRASE", codes)
        self.assertIn("MARKDOWN_ARTIFACT", codes)

    def test_feedback_contains_errors(self):
        result = {"passed": False, "errors": [{"code": "UNGROUNDED_NUMBER", "message": "Число 99.9"}]}
        feedback = verifier.format_feedback(result)
        self.assertIn("UNGROUNDED_NUMBER", feedback)
        self.assertIn("99.9", feedback)

    def test_skip_post_always_passes(self):
        result = verifier.verify_post({"should_post": False}, "", None, {})
        self.assertTrue(result["passed"])


class EnricherParserTests(unittest.TestCase):
    def test_moex_candles(self):
        payload = {"candles": {"columns": ["open", "close", "begin"], "data": [[1, 100.5, "2026-12-01"], [2, 101.5, "2026-12-02"], [3, 102.0, "2026-12-03"]]}}
        labels, values = enricher.parse_moex_candles(payload)
        self.assertEqual(values, [100.5, 101.5, 102.0])
        self.assertEqual(labels, ["01.12", "02.12", "03.12"])

    def test_fred_csv_skips_gaps(self):
        csv_text = "observation_date,DGS10\n2026-12-01,4.10\n2026-12-02,.\n2026-12-03,4.20\n2026-12-04,4.25\n"
        labels, values = enricher.parse_fred_csv(csv_text)
        self.assertEqual(values, [4.1, 4.2, 4.25])
        self.assertEqual(labels, ["01.12", "03.12", "04.12"])

    def test_cbr_xml_nominal_and_comma(self):
        xml = """<ValCurs><Valute><CharCode>USD</CharCode><Nominal>1</Nominal><Value>78,1234</Value></Valute>
        <Valute><CharCode>CNY</CharCode><Nominal>10</Nominal><Value>108,5000</Value></Valute></ValCurs>"""
        rates = enricher.parse_cbr_xml(xml)
        self.assertAlmostEqual(rates["USD"], 78.1234)
        self.assertAlmostEqual(rates["CNY"], 10.85)

    def test_sec_companyfacts_dedup_latest_filed(self):
        payload = {
            "facts": {
                "us-gaap": {
                    "Revenues": {
                        "units": {
                            "USD": [
                                {"form": "10-Q", "fy": 2026, "fp": "Q1", "start": "2026-01-01", "end": "2026-03-31", "val": 100, "filed": "2026-05-01"},
                                {"form": "10-Q", "fy": 2026, "fp": "Q1", "start": "2026-01-01", "end": "2026-03-31", "val": 110, "filed": "2026-07-01"},
                                {"form": "10-Q", "fy": 2026, "fp": "Q2", "start": "2026-04-01", "end": "2026-06-30", "val": 120, "filed": "2026-08-01"},
                            ]
                        }
                    }
                }
            }
        }
        labels, values = enricher.parse_sec_companyfacts(payload)
        self.assertEqual(labels, ["2026-03-31", "2026-06-30"])
        self.assertAlmostEqual(values[0], 110 / 1e9)
        self.assertAlmostEqual(values[1], 120 / 1e9)

    def test_coingecko_market_chart(self):
        payload = {"prices": [[1766534400000 + i * 3600000, 100 + i] for i in range(20)]}
        labels, values = enricher.parse_coingecko_market_chart(payload)
        self.assertEqual(len(values), enricher.MAX_SERIES_POINTS)
        self.assertEqual(len(labels), len(values))

    def test_detect_entities(self):
        found = enricher.detect_market_entities("Bitcoin вырос, ЦБ РФ сохранил ключевую ставку, NVIDIA отчиталась")
        self.assertIn("bitcoin", found)
        self.assertIn("cbr", found)
        self.assertIn("nvda", found)


class AnalyticsTests(unittest.TestCase):
    def test_parse_views_suffixes(self):
        self.assertEqual(analytics_feedback.parse_views("2.1K"), 2100)
        self.assertEqual(analytics_feedback.parse_views("1,2K"), 1200)
        self.assertEqual(analytics_feedback.parse_views("345"), 345)
        self.assertEqual(analytics_feedback.parse_views("1.5M"), 1500000)

    def test_parse_preview_and_metrics(self):
        html = """
        <div class="tgme_widget_message_wrap">
          <div data-post="StonksFinAl/10">
            <time datetime="2026-12-20T10:00:00+00:00"></time>
            <div class="tgme_widget_message_views">2.1K</div>
            <div class="tgme_widget_message_reactions">
              <span class="tgme_reaction">👍 21</span>
            </div>
          </div>
        </div>
        """
        posts = analytics_feedback.parse_telegram_preview(html)
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["views"], 2100)
        self.assertEqual(posts[0]["reactions"], 21)
        now = datetime.fromisoformat("2026-12-24T10:00:00+00:00")
        state_posts = [{"date": "2026-12-20T10:05:00+00:00", "rubric": "deep_signal"}]
        rows = analytics_feedback.compute_post_metrics(posts, state_posts, 21000, None, now=now)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["rubric"], "deep_signal")
        self.assertAlmostEqual(rows[0]["err"], 0.1)

    def test_cold_start_keeps_weights(self):
        config = load_config()
        stats = {"market_fintech": {"count": 2, "mean_R": 5.0}}
        before, after, diag = analytics_feedback.update_weights(config, stats)
        self.assertFalse(diag["changed"])
        self.assertTrue(diag["coldStartFrozen"])
        self.assertEqual(before, after)

    def test_weight_update_respects_step_and_bounds(self):
        config = load_config()
        stats = {
            "market_fintech": {"count": 10, "mean_R": 3.0},
            "deep_signal": {"count": 10, "mean_R": 0.2},
            "it_hype": {"count": 10, "mean_R": 0.5},
            "light_irony": {"count": 10, "mean_R": 0.1},
        }
        before, after, diag = analytics_feedback.update_weights(config, stats)
        self.assertTrue(diag["changed"])
        self.assertAlmostEqual(sum(after.values()), sum(before.values()), places=1)
        for rubric in config["rubrics"]:
            rid = rubric["id"]
            low, high = config["analytics"]["bounds"][rid]
            self.assertGreaterEqual(after[rid], low)
            self.assertLessEqual(after[rid], high)
            self.assertLessEqual(abs(after[rid] - before[rid]), config["analytics"]["maxStepPp"] + 1e-6)


class VisualRouterTests(unittest.TestCase):
    def _post(self, rubric, cover=None):
        return {
            "should_post": True,
            "rubric": rubric,
            "topic_fingerprint": "Тема недели",
            "cover": cover or {"headline": "Тема", "subheadline": "", "kpis": [{"value": "1", "label": "x"}], "chart": {"enabled": False, "title": "", "labels": [], "values": []}},
        }

    def test_irony_is_always_plain_text(self):
        fmt, reason = visual_router.choose_format(self._post("light_irony"), {}, load_config())
        self.assertEqual(fmt, "plain_text")

    def test_anti_monotony_blocks_third_image_chart(self):
        state = {"publishedPosts": [{"visualFormat": "image_chart"}, {"visualFormat": "image_chart"}]}
        post = self._post("market_fintech")
        post["cover"]["chart"] = {"enabled": True, "title": "x", "labels": ["a", "b", "c"], "values": [1, 2, 3]}
        fmt, reason = visual_router.choose_format(post, state, load_config())
        self.assertNotEqual(fmt, "image_chart")

    @mock.patch("visual_router.ffmpeg_available", return_value=True)
    def test_deep_signal_prefers_video_with_long_series(self, _ff):
        self.assertEqual(visual_router.FPS, 24)
        self.assertEqual(visual_router.SECONDS, 6)
        self.assertEqual(visual_router.SUMMARY_SECONDS, 1.5)
        self.assertEqual((visual_router.WIDTH, visual_router.HEIGHT), (1280, 720))
        enrichment = {"series": [{"source": "fran", "symbol": "DGS10", "title": "Yield", "unit": "%", "labels": [str(i) for i in range(12)], "values": [float(i) for i in range(12)]}]}
        fmt, reason = visual_router.choose_format(self._post("deep_signal"), {}, load_config(), enrichment)
        self.assertEqual(fmt, "video_chart")

    def test_mp4_renderer_uses_h264_yuv420p_and_faststart(self):
        source = (BOT_DIR / "visual_router.py").read_text(encoding="utf-8")
        for marker in ("libx264", "yuv420p", "faststart", "crf", "main", "3.1"):
            self.assertIn(marker, source)
        post = self._post("deep_signal")
        self.assertEqual(post["should_post"], True)

    def test_finalize_sets_chart_from_series(self):
        enrichment = {"series": [{"source": "moex_iss", "symbol": "IMOEX", "title": "IMOEX", "unit": "points", "labels": [f"d{i}" for i in range(12)], "values": [100 + i for i in range(12)]}]}
        post = self._post("market_fintech")
        result = visual_router.finalize_visual_format(post, load_config(), {}, enrichment)
        self.assertTrue(result["cover"]["chart"]["enabled"])
        self.assertEqual(len(result["cover"]["chart"]["values"]), 6)
        self.assertEqual(len(result["market_series"]["values"]), 12)


class LongreadTests(unittest.TestCase):
    def test_five_headlines_and_sections(self):
        post = {"date": "2026-12-23T10:00:00+00:00", "rubric": "deep_signal", "headline": "Экономика инференса LLM", "topic_fingerprint": "Экономика инференса LLM", "urls": ["https://habr.com/ru/articles/1/"]}
        headlines = longread_draft.build_headlines(post)
        self.assertEqual(len(headlines), 5)
        platforms = {h["platform"] for h in headlines}
        self.assertEqual(platforms, {"Habr", "VC.ru", "Smart-Lab"})
        draft = longread_draft.build_draft(post, load_config(), {"series": [{"title": "IMOEX", "source": "moex_iss", "symbol": "IMOEX", "labels": ["01.12", "02.12"], "values": [1, 2]}]})
        for marker in ("5 заголовков", "Рыночные данные", "Python", "https://t.me/StonksFinAl"):
            self.assertIn(marker, draft)
        drafts = longread_draft.build_platform_drafts(
            post,
            load_config(),
            {"series": [{"title": "IMOEX", "source": "moex_iss", "symbol": "IMOEX", "labels": ["01.12", "02.12"], "values": [1, 2]}]},
        )
        self.assertEqual(set(drafts), {"habr_dossier.md", "smartlab_draft.md", "vc_draft.md"})
        for name, text in drafts.items():
            self.assertTrue(text.strip(), name)
            self.assertIn("https://t.me/StonksFinAl", text, name)


class PlannerTests(unittest.TestCase):
    def test_content_plan_slots_in_msk(self):
        cases = [
            ("2026-12-21T05:45:00+00:00", "mon_morning", "market_fintech", "main"),
            ("2026-12-22T10:00:00+00:00", "tue_midday", "market_fintech", "main"),
            ("2026-12-23T16:00:00+00:00", "wed_poll", "poll_interactive", "poll"),
            ("2026-12-26T09:00:00+00:00", "sat_poll", "poll_interactive", "poll"),
            ("2026-12-27T16:00:00+00:00", "sun_digest", "weekly_digest", "digest"),
        ]
        for iso, label, rubric, kind in cases:
            result = planner.plan(datetime.fromisoformat(iso))
            self.assertTrue(result["should_run"], iso)
            self.assertEqual(result["label"], label)
            self.assertEqual(result["rubric"], rubric)
            self.assertEqual(result["kind"], kind)

    def test_outside_window_skips(self):
        result = planner.plan(datetime.fromisoformat("2026-12-21T03:00:00+00:00"))
        self.assertFalse(result["should_run"])
        self.assertEqual(result["reason"], "outside_schedule_window")

    def test_delayed_run_still_matches_slot(self):
        result = planner.plan(datetime.fromisoformat("2026-12-21T06:15:00+00:00"))
        self.assertTrue(result["should_run"])
        self.assertEqual(result["label"], "mon_morning")
        self.assertLessEqual(result["delta_minutes"], 100)

    def test_manual_force_slot(self):
        result = planner.plan(
            datetime.fromisoformat("2026-12-25T12:00:00+00:00"),
            slot="poll",
            force=True,
        )
        self.assertTrue(result["should_run"])
        self.assertEqual(result["rubric"], "poll_interactive")
        self.assertEqual(result["reason"], "manual_force")

    def test_closest_pending_slot_wins_inside_catchup_window(self):
        # 13:00 MSK Tuesday: morning (255 min overdue) is still inside the
        # 360-min window, but the midday slot at 13:00:00 must be chosen.
        result = planner.plan(datetime.fromisoformat("2026-12-22T10:00:00+00:00"))
        self.assertTrue(result["should_run"])
        self.assertEqual(result["label"], "tue_midday")
        self.assertEqual(result["delta_minutes"], 0.0)
        self.assertEqual(result["reason"], "schedule_window")

    def test_early_tolerance_and_window_bounds(self):
        early = planner.plan(datetime.fromisoformat("2026-12-21T05:30:00+00:00"))
        self.assertTrue(early["should_run"])
        self.assertEqual(early["label"], "mon_morning")
        too_early = planner.plan(datetime.fromisoformat("2026-12-21T05:20:00+00:00"))
        self.assertFalse(too_early["should_run"])
        self.assertEqual(too_early["reason"], "outside_schedule_window")
        edge = planner.plan(datetime.fromisoformat("2026-12-26T15:00:00+00:00"))
        self.assertTrue(edge["should_run"])
        self.assertEqual(edge["label"], "sat_poll")
        self.assertEqual(edge["delta_minutes"], 360.0)
        outside = planner.plan(datetime.fromisoformat("2026-12-26T15:05:00+00:00"))
        self.assertFalse(outside["should_run"])
        self.assertEqual(outside["reason"], "outside_schedule_window")

    def test_queued_item_publishes_before_generation_and_ignores_disabled_autopost(self):
        store = {
            "items": [
                {
                    "id": "q-1",
                    "status": "queued",
                    "scheduledFor": "2026-12-21T05:45:00+00:00",
                    "headline": "Из очереди",
                    "post": {"rubric": "market_fintech"},
                }
            ],
            "settings": {"autopostEnabled": False},
        }
        result = planner.plan(
            datetime.fromisoformat("2026-12-21T06:00:00+00:00"),
            state={},
            store=store,
            config={"autopostEnabled": False},
        )
        self.assertTrue(result["should_run"])
        self.assertEqual(result["mode"], "publish_queued")
        self.assertEqual(result["queue_item_id"], "q-1")
        self.assertEqual(result["reason"], "queued_item_due")

        disabled = planner.plan(
            datetime.fromisoformat("2026-12-21T05:45:00+00:00"),
            config={"autopostEnabled": False},
        )
        self.assertFalse(disabled["should_run"])
        self.assertEqual(disabled["reason"], "autopost_disabled")

    def test_plan_does_not_publish_expired_or_unknown_queued_items(self):
        # 15:00 MSK Monday: mon_morning started 375 min ago (past the 360-min
        # catch-up window), while mon_evening is still in the future.
        expired_store = {
            "items": [
                {
                    "id": "expired-q",
                    "status": "queued",
                    "slotKey": "2026-12-21:mon_morning",
                    "headline": "Просроченный пост",
                    "post": {"rubric": "market_fintech"},
                }
            ],
            "settings": {},
        }
        expired = planner.plan(
            datetime.fromisoformat("2026-12-21T12:00:00+00:00"),
            state={},
            store=expired_store,
            config={"autopostEnabled": True},
        )
        self.assertFalse(expired["should_run"])
        self.assertNotEqual(expired.get("mode"), "publish_queued")

        # 09:00 MSK Monday: the morning window is open, but an unknown slot
        # without an explicit timestamp must not silently publish early.
        unknown_store = {
            "items": [
                {
                    "id": "unknown-q",
                    "status": "queued",
                    "slotKey": "2099-01-01:future_slot",
                    "headline": "Неизвестный слот",
                    "post": {"rubric": "market_fintech"},
                }
            ],
            "settings": {},
        }
        unknown = planner.plan(
            datetime.fromisoformat("2026-12-21T06:00:00+00:00"),
            state={},
            store=unknown_store,
            config={"autopostEnabled": True},
        )
        self.assertNotEqual(unknown.get("mode"), "publish_queued")
        self.assertNotEqual(unknown.get("queue_item_id"), "unknown-q")

    def test_anti_burst_and_slot_idempotency(self):
        recent = {"lastPublishedAt": "2026-12-21T06:00:00+00:00"}
        burst = planner.plan(
            datetime.fromisoformat("2026-12-21T06:30:00+00:00"), state=recent
        )
        self.assertFalse(burst["should_run"])
        self.assertIn("anti_burst", burst["reason"])
        self.assertEqual(planner.ANTI_BURST_MINUTES, 150)

        handled = {"slots": {"2026-12-21:mon_morning": {"status": "published"}}}
        idem = planner.plan(
            datetime.fromisoformat("2026-12-21T05:45:00+00:00"), state=handled
        )
        self.assertFalse(idem["should_run"])
        self.assertEqual(idem["reason"], "slot_already_published")


class NliVerifierTests(unittest.TestCase):
    def test_nli_applies_to_numeric_posts_with_high_signal(self):
        numeric = {
            "should_post": True,
            "signal_score": 70,
            "post_html": "<b>Выручка выросла на 12,4% до 1,5 млрд рублей</b>",
        }
        self.assertTrue(verifier.nli_applies(numeric))
        low = dict(numeric, signal_score=60)
        self.assertFalse(verifier.nli_applies(low))
        non_numeric = dict(numeric, post_html="<b>Без цифр</b>")
        self.assertFalse(verifier.nli_applies(non_numeric))
        self.assertEqual(verifier.NLI_VERDICTS, ("SUPPORTED", "REFUTED", "INSUFFICIENT_INFO"))

    def test_nli_check_verdict_and_soft_degradation(self):
        post = {
            "should_post": True,
            "signal_score": 80,
            "post_html": "<b>Выручка выросла на 12,4% до 1,5 млрд рублей</b>",
        }
        source = "Выручка выросла на 12,4% до 1,5 млрд рублей по итогам квартала."
        supported = verifier.nli_check(
            post,
            source,
            {},
            runner=lambda model, prompt: '{"verdict":"SUPPORTED","reason":"подтверждено"}',
        )
        self.assertEqual(supported["verdict"], "SUPPORTED")
        self.assertTrue(supported["passed"])
        self.assertFalse(supported["skipped"])
        refuted = verifier.nli_check(
            post,
            source,
            {},
            runner=lambda model, prompt: '{"verdict":"REFUTED","reason":"противоречит"}',
        )
        self.assertEqual(refuted["verdict"], "REFUTED")
        self.assertFalse(refuted["passed"])
        degraded = verifier.nli_check(
            post,
            source,
            {},
            runner=mock.Mock(side_effect=RuntimeError("boom")),
        )
        self.assertEqual(degraded["verdict"], "nli_skipped")
        self.assertTrue(degraded["passed"])
        self.assertTrue(degraded["skipped"])


class ConfigV2Tests(unittest.TestCase):
    def test_v2_config_blocks(self):
        config = load_config()
        self.assertEqual(config["signals"]["minSignalScore"], 50)
        self.assertEqual(config["signals"]["flagshipScore"], 70)
        self.assertEqual(config["visual"]["video"]["fps"], 24)
        self.assertEqual(config["visual"]["video"]["seconds"], 6)
        self.assertEqual(config["visual"]["video"]["summarySeconds"], 1.5)
        self.assertEqual(config["visual"]["video"]["width"], 1280)
        self.assertEqual(config["visual"]["video"]["height"], 720)
        self.assertEqual(config["verifier"]["maxCorrections"], 2)
        self.assertEqual(config["moderation"]["cronMinutes"], 15)
        self.assertEqual(config["moderation"]["autoPublishMinutes"], 90)
        self.assertEqual(config["moderation"]["autoCancelMinutes"], 120)
        self.assertEqual(config["analytics"]["alpha"], 0.25)
        self.assertEqual(config["analytics"]["maxStepPp"], 4)
        self.assertIn("poll_interactive", [r["id"] for r in config["contentPlan"]["extraRubrics"]])
        self.assertIn("telegram_ads", config["externalFunnels"]["disallowedInRfFrom2027"])
        weights = {r["id"]: r["weight"] for r in config["rubrics"]}
        self.assertEqual(weights, {"market_fintech": 30, "it_hype": 25, "deep_signal": 25, "light_irony": 10})

    def test_prompt_includes_live_context(self):
        config = load_config()
        prompt = generate_post.build_prompt(
            "editorial",
            {"candidates": [{"title": "T", "url": "https://x.com", "signal_score": 80}], "clusters": [{"cluster_id": "c1", "title": "T", "signal_score": 80}], "maxSignalScore": 80},
            "auto",
            Path("/tmp/out.json"),
            {"source_fulltext": "Выручка 12,4 млрд", "enrichment": {"series": [{"title": "IMOEX"}]}, "recent_visual_formats": ["image_chart"]},
        )
        self.assertIn("sourceFullText", prompt)
        self.assertIn("marketData", prompt)
        self.assertIn("12,4 млрд", prompt)

    def test_opencode_standalone_flag_detection(self):
        fake_bin = "/usr/bin/opencode-test"
        generate_post._OPENCODE_STANDALONE_SUPPORT.clear()
        with mock.patch.object(
            generate_post.subprocess,
            "run",
            return_value=mock.Mock(returncode=0, stdout="Options:\n  --standalone", stderr=""),
        ):
            self.assertTrue(generate_post.opencode_supports_standalone(fake_bin))
        generate_post._OPENCODE_STANDALONE_SUPPORT.clear()
        with mock.patch.object(
            generate_post.subprocess,
            "run",
            return_value=mock.Mock(returncode=0, stdout="Options:\n  --model", stderr=""),
        ):
            self.assertFalse(generate_post.opencode_supports_standalone(fake_bin))
        generate_post._OPENCODE_STANDALONE_SUPPORT.clear()

    def test_signal_gate_can_be_bypassed_for_panel_generation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidates = root / "candidates.json"
            output = root / "post.json"
            candidates.write_text(
                json.dumps(
                    {
                        "candidates": [{"title": "Слабая тема", "url": "https://example.com"}],
                        "maxSignalScore": 10,
                        "signalGatePassed": False,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            argv = [
                "generate_post.py",
                "--candidates",
                str(candidates),
                "--output",
                str(output),
                "--config",
                str(BOT_DIR / "config.json"),
                "--state",
                str(root / "state.json"),
                "--offline-context",
            ]
            # Isolate the test from the workflow trigger (schedule) that may run verification.
            with mock.patch.dict(
                "os.environ",
                {
                    "FINAL_SIGNAL_GATE_BYPASS": "1",
                    "FINAL_SLOT_KIND": "main",
                    "GITHUB_EVENT_NAME": "workflow_dispatch",
                },
                clear=True,
            ), mock.patch.object(sys, "argv", argv), mock.patch.object(
                generate_post,
                "generate_with_backend",
                side_effect=RuntimeError("backend-reached"),
            ):
                with self.assertRaisesRegex(RuntimeError, "backend-reached"):
                    generate_post.main()


class ScheduleGuardTests(unittest.TestCase):
    def test_legacy_schedule_guard_requires_control_flag(self):
        cases = [
            ({}, False, False),
            ({"GITHUB_EVENT_NAME": "workflow_dispatch"}, False, False),
            ({"GITHUB_EVENT_NAME": "schedule"}, True, True),
            (
                {"GITHUB_EVENT_NAME": "schedule", "FINAL_SCHEDULE_CONTROL": "true"},
                False,
                False,
            ),
        ]
        for env, expected_collector, expected_generator in cases:
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=True):
                self.assertEqual(collector.legacy_schedule_blocked(), expected_collector)
                self.assertEqual(generate_post.legacy_schedule_blocked(), expected_generator)

    def test_legacy_schedule_skips_generation_without_llm(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            candidates = root / "candidates.json"
            output = root / "post.json"
            candidates.write_text(
                json.dumps(
                    {
                        "candidates": [{"title": "Тема", "url": "https://example.com"}],
                        "maxSignalScore": 80,
                        "signalGatePassed": True,
                    },
                    ensure_ascii=False,
                ),
                encoding="utf-8",
            )
            argv = [
                "generate_post.py",
                "--candidates",
                str(candidates),
                "--output",
                str(output),
                "--config",
                str(BOT_DIR / "config.json"),
                "--state",
                str(root / "state.json"),
                "--offline-context",
            ]
            with mock.patch.dict(
                os.environ, {"GITHUB_EVENT_NAME": "schedule"}, clear=True
            ), mock.patch.object(sys, "argv", argv), mock.patch.object(
                generate_post, "generate_with_backend"
            ) as backend:
                code = generate_post.main()
            self.assertEqual(code, 0)
            backend.assert_not_called()
            payload = json.loads(output.read_text(encoding="utf-8"))
            self.assertFalse(payload["should_post"])
            self.assertEqual(payload["skip_reason"], "legacy_schedule_disabled")


if __name__ == "__main__":
    unittest.main(verbosity=2)
