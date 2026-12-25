#!/usr/bin/env python3
"""Offline smoke tests for the FinAl autopost system (unittest, no Telegram calls)."""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
BOT_DIR = ROOT / "fintech_bot"
sys.path.insert(0, str(BOT_DIR))

import generate_post  # noqa: E402
import publisher  # noqa: E402

WORKFLOW_PATH = ROOT / ".github" / "workflows" / "fintech-autopost.yml"
PLANNER_WORKFLOW_PATH = ROOT / ".github" / "workflows" / "final-planner.yml"


class ConfigAndWorkflowTests(unittest.TestCase):
    def test_config_json_valid(self) -> None:
        with (BOT_DIR / "config.json").open("r", encoding="utf-8") as fh:
            config = json.load(fh)
        self.assertEqual(config["brandName"], "FinAl")
        self.assertEqual(config["channelHandle"], "@StonksFinAl")
        self.assertEqual(config["brandTagline"], "FINTECH • РЫНОК • IT")
        self.assertIn(config["coverMode"], ("card", "ai_photo"))
        self.assertIn(config["coverTheme"], ("dark", "light"))
        self.assertEqual(config["maxPostChars"], 940)
        self.assertEqual(config["lookbackHours"], 36)
        self.assertTrue(config["defaultModel"])
        self.assertGreaterEqual(len(config["fallbackModels"]), 1)
        rubric_ids = {r["id"] for r in config["rubrics"]}
        self.assertEqual(
            rubric_ids, {"market_fintech", "it_hype", "deep_signal", "light_irony"}
        )
        self.assertTrue(6 <= len(config["sources"]["rss"]) <= 8)
        self.assertTrue(4 <= len(config["sources"]["googleNewsQueries"]) <= 5)
        self.assertTrue(3 <= len(config["sources"]["telegramChannels"]) <= 5)
        self.assertIn("titleSimilarityThreshold", config["dedup"])

    def test_state_json_valid(self) -> None:
        with (BOT_DIR / "state.json").open("r", encoding="utf-8") as fh:
            state = json.load(fh)
        for key in (
            "seenUrls",
            "telegramLastIds",
            "publishedPosts",
            "lastRunAt",
            "lastPublishedAt",
        ):
            self.assertIn(key, state)
        self.assertIsInstance(state["seenUrls"], list)
        self.assertIsInstance(state["telegramLastIds"], dict)
        self.assertIsInstance(state["publishedPosts"], list)

    def test_workflow_yaml_valid_and_secret_isolated(self) -> None:
        with WORKFLOW_PATH.open("r", encoding="utf-8") as fh:
            workflow = yaml.safe_load(fh)
        self.assertIsInstance(workflow, dict)
        jobs = workflow["jobs"]
        for job_name in ("attempt_1", "attempt_2", "attempt_3"):
            self.assertIn(job_name, jobs)
            steps = jobs[job_name]["steps"]
            names = [step.get("name") for step in steps]
            self.assertIn("Collect sources", names)
            self.assertIn("Generate post", names)
            self.assertIn("Generate cover", names)
            self.assertIn("Publish to Telegram", names)
            for step in steps:
                step_text = json.dumps(step, ensure_ascii=False)
                if "TG_BOT_TOKEN" in step_text:
                    self.assertEqual(step.get("name"), "Publish to Telegram")
                if step.get("name") in ("Collect sources", "Generate post", "Generate cover"):
                    self.assertNotIn("TG_BOT_TOKEN", step_text)
                if step.get("name") in ("Collect sources", "Generate cover"):
                    self.assertNotIn("secrets.", step_text)
        self.assertEqual(jobs["attempt_2"]["needs"], "attempt_1")
        self.assertEqual(jobs["attempt_3"]["needs"], ["attempt_1", "attempt_2"])

    def test_planner_workflow_schedule_and_isolation(self) -> None:
        with PLANNER_WORKFLOW_PATH.open("r", encoding="utf-8") as fh:
            raw = fh.read()
        with PLANNER_WORKFLOW_PATH.open("r", encoding="utf-8") as fh:
            workflow = yaml.safe_load(fh)
        self.assertIsInstance(workflow, dict)
        crons = [item["cron"] for item in workflow[True]["schedule"]]
        self.assertEqual(
            crons,
            [
                "17 5 * * 1-5",
                "43 9 * * 1-5",
                "13 16 * * 2,3,4",
                "43 15 * * 0,1,5",
                "43 8 * * 6",
                "23 */2 * * *",
            ],
        )
        self.assertIn("workflow_dispatch", workflow[True])
        self.assertNotIn("repository_dispatch", workflow[True])
        self.assertEqual(workflow["concurrency"]["group"], "final-fintech-pipeline")
        self.assertIs(workflow["concurrency"]["cancel-in-progress"], False)

        jobs = workflow["jobs"]
        for job_name in ("plan", "autopost", "publish_queued", "notify_failure"):
            self.assertIn(job_name, jobs)
            self.assertEqual(jobs[job_name]["runs-on"], "ubuntu-24.04")
        plan = jobs["plan"]
        for key in (
            "should_run",
            "mode",
            "queue_item_id",
            "slot_key",
            "scheduled_msk",
            "scheduled_label",
        ):
            self.assertIn(key, plan["outputs"])
        plan_text = json.dumps(plan, ensure_ascii=False)
        self.assertIn("planner.py", plan_text)
        self.assertIn("fintech_bot/panel_store.json", plan_text)

        autopost = jobs["autopost"]
        steps = autopost["steps"]
        names = [step.get("name") for step in steps]
        for required in ("Collect sources", "Generate post", "Generate cover", "Publish to Telegram"):
            self.assertIn(required, names)
        publish = next(s for s in steps if s.get("name") == "Publish to Telegram")
        publish_env = publish.get("env", {})
        self.assertIn("TG_BOT_TOKEN", publish_env)
        self.assertIn("FINAL_SLOT_KEY", publish_env)
        self.assertIn("FINAL_SLOT_SCHEDULED_LABEL", publish_env)
        for step in steps:
            step_text = json.dumps(step, ensure_ascii=False)
            if "TG_BOT_TOKEN" in step_text:
                self.assertEqual(step.get("name"), "Publish to Telegram")
            if step.get("name") in ("Collect sources", "Generate post", "Generate cover"):
                self.assertNotIn("TG_BOT_TOKEN", step_text)

        queued_text = json.dumps(jobs["publish_queued"], ensure_ascii=False)
        self.assertIn("publish_queued", str(jobs["publish_queued"].get("if", "")))
        self.assertIn("publish_item", queued_text)
        self.assertIn("queue_item_id", queued_text)
        for step in jobs["publish_queued"]["steps"]:
            step_text = json.dumps(step, ensure_ascii=False)
            if "TG_BOT_TOKEN" in step_text:
                self.assertEqual(step.get("name"), "Publish queued panel item")

        notify = jobs["notify_failure"]
        self.assertIn("failure()", str(notify.get("if", "")))
        notify_text = json.dumps(notify, ensure_ascii=False)
        self.assertIn("TG_TEST_CHANNEL_ID", notify_text)
        self.assertIn("TG_BOT_TOKEN", notify_text)

        for forbidden in (
            "MODERATION_",
            "PANEL_WORKER_URL",
            "final_panel.json",
            "fintech_bot/panel_media",
            "ubuntu-latest",
        ):
            self.assertNotIn(forbidden, raw)


class SanitizerTests(unittest.TestCase):
    def test_escape_and_strip_disallowed_tags(self) -> None:
        raw = '<div>Привет <script>alert("x")</script> & <b>мир</b></div>'
        cleaned = publisher.sanitize_telegram_html(raw)
        self.assertNotIn("<script", cleaned)
        self.assertNotIn("<div", cleaned)
        self.assertNotIn("alert", cleaned)
        self.assertIn("&amp;", cleaned)
        self.assertIn("<b>мир</b>", cleaned)
        self.assertIn("Привет", cleaned)

    def test_javascript_href_blocked(self) -> None:
        raw = '<a href="javascript:alert(1)">клик</a> <a href="https://example.com">ок</a>'
        cleaned = publisher.sanitize_telegram_html(raw)
        self.assertNotIn("javascript", cleaned.lower())
        self.assertNotIn("<a href=\"javascript", cleaned)
        self.assertIn("клик", cleaned)
        self.assertIn('<a href="https://example.com">ок</a>', cleaned)

    def test_unclosed_tags_autoclose_and_quotes(self) -> None:
        raw = '<b>жирный <a href="https://example.com/?a=1&b=2">ссылка'
        cleaned = publisher.sanitize_telegram_html(raw)
        self.assertIn('<a href="https://example.com/?a=1&amp;b=2">', cleaned)
        self.assertTrue(cleaned.endswith("</a></b>"))
        extra = "текст</b></i><b>ок"
        cleaned_extra = publisher.sanitize_telegram_html(extra)
        self.assertEqual(cleaned_extra, "текст<b>ок</b>")

    def test_long_text_over_1000_chars(self) -> None:
        raw = "<b>Заголовок</b>\n\n" + ("Длинный текст новости. " * 60)
        cleaned = publisher.sanitize_telegram_html(raw)
        self.assertGreater(len(cleaned), 1000)
        self.assertTrue(cleaned.startswith("<b>Заголовок</b>"))
        self.assertEqual(cleaned.count("<b>"), cleaned.count("</b>"))

    def test_blank_lines_collapsed(self) -> None:
        cleaned = publisher.sanitize_telegram_html("a\n\n\n\n\nb")
        self.assertEqual(cleaned, "a\n\nb")


class JsonExtractionTests(unittest.TestCase):
    def test_extract_from_dirty_opencode_output(self) -> None:
        dirty = (
            "\x1b[32mOpenCode run started\x1b[0m\n"
            "Here is the result:\n"
            "```json\n"
            '{"should_post": true, "rubric": "it_hype", "cover": {"kpis": [], '
            '"chart": {"enabled": false, "labels": [], "values": []}}}\n'
            "```\n"
            "Done.\n"
        )
        data = generate_post.extract_json_object(dirty)
        self.assertIsNotNone(data)
        self.assertEqual(data["rubric"], "it_hype")

    def test_extract_with_braces_in_strings(self) -> None:
        raw = 'prefix {"a": "brace } inside", "b": {"c": 1}} suffix {"x": 2}'
        data = generate_post.extract_json_object(raw)
        self.assertEqual(data, {"a": "brace } inside", "b": {"c": 1}})


class CoverGenerationTests(unittest.TestCase):
    def _run_cover(self, post: dict, temp_dir: Path, name: str) -> Path:
        post_path = temp_dir / f"{name}.json"
        cover_path = temp_dir / f"{name}.png"
        with post_path.open("w", encoding="utf-8") as fh:
            json.dump(post, fh, ensure_ascii=False)
        result = subprocess.run(
            [
                sys.executable,
                str(BOT_DIR / "cover_generator.py"),
                "--post",
                str(post_path),
                "--config",
                str(BOT_DIR / "config.json"),
                "--output",
                str(cover_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
            shell=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(cover_path.is_file())
        self.assertGreater(cover_path.stat().st_size, 10 * 1024)
        with Image.open(cover_path) as img:
            self.assertEqual(img.size, (1200, 675))
        return cover_path

    def test_cover_card_with_kpis(self) -> None:
        post = {
            "should_post": True,
            "rubric": "market_fintech",
            "rubric_label": "ФИНТЕХ",
            "topic_fingerprint": "Банки внедряют ИИ",
            "cover": {
                "headline": "Банки ускоряют внедрение ИИ",
                "subheadline": "Инвестиции в финтех растут третий квартал подряд",
                "kpis": [
                    {"value": "+42%", "label": "внедрение AI"},
                    {"value": "$12.4B", "label": "инвестиции"},
                    {"value": "17", "label": "крупных банков"},
                ],
                "chart": {
                    "enabled": False,
                    "title": "",
                    "labels": [],
                    "values": [],
                },
                "image_prompt_en": "minimalist fintech illustration without text",
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            temp_dir = Path(tmp)
            cover = self._run_cover(post, temp_dir, "cover_kpi")
            self.assertTrue(cover.exists())
            cover.unlink()
            self.assertFalse(cover.exists())

    def test_cover_card_with_chart(self) -> None:
        post = {
            "should_post": True,
            "rubric": "deep_signal",
            "rubric_label": "РАЗБОР",
            "topic_fingerprint": "Рост платёжных сервисов",
            "cover": {
                "headline": "Платежи через СБП бьют рекорды",
                "subheadline": "Динамика транзакций за четыре квартала",
                "kpis": [],
                "chart": {
                    "enabled": True,
                    "title": "Транзакции, млрд",
                    "labels": ["Q1", "Q2", "Q3", "Q4"],
                    "values": [12, 18, 25, 31],
                },
                "image_prompt_en": "minimalist payments illustration without text",
            },
        }
        with tempfile.TemporaryDirectory() as tmp:
            temp_dir = Path(tmp)
            cover = self._run_cover(post, temp_dir, "cover_chart")
            self.assertTrue(cover.exists())
            cover.unlink()
            self.assertFalse(cover.exists())


class SecurityTests(unittest.TestCase):
    def test_no_hardcoded_tokens_in_created_files(self) -> None:
        created = [
            BOT_DIR / "config.json",
            BOT_DIR / "state.json",
            BOT_DIR / "requirements.txt",
            BOT_DIR / "editorial_prompt.md",
            BOT_DIR / "collector.py",
            BOT_DIR / "generate_post.py",
            BOT_DIR / "cover_generator.py",
            BOT_DIR / "publisher.py",
            BOT_DIR / "test_smoke.py",
            BOT_DIR / "README.md",
            WORKFLOW_PATH,
            PLANNER_WORKFLOW_PATH,
        ]
        token_re = re.compile(r"(?<!\d)\d{7,12}:[A-Za-z0-9_-]{30,}")
        openai_re = re.compile(r"sk-[A-Za-z0-9]{20,}")
        for path in created:
            if not path.exists():
                continue
            text = path.read_text(encoding="utf-8")
            self.assertIsNone(token_re.search(text), f"token-like value in {path}")
            self.assertIsNone(openai_re.search(text), f"key-like value in {path}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
