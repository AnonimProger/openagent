#!/usr/bin/env python3
"""Offline tests for FinAl Studio backend (Pages Functions) and workflows."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import yaml

ROOT = Path(__file__).resolve().parent.parent
BOT_DIR = ROOT / "fintech_bot"
sys.path.insert(0, str(BOT_DIR))

import control  # noqa: E402
import panel_store  # noqa: E402
import planner  # noqa: E402
import state_store  # noqa: E402


def load_config():
    return json.loads((BOT_DIR / "config.json").read_text(encoding="utf-8"))


class StateStoreTests(unittest.TestCase):
    def test_slot_idempotency_record(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "state.json"
            state = state_store.load_state(path)
            slot = {
                "slotKey": "2026-12-21:mon_morning",
                "label": "mon_morning",
                "kind": "main",
                "rubric": "market_fintech",
                "scheduledFor": "2026-12-21T05:45:00+00:00",
                "scheduledLabel": "2026-12-21 08:45 МСК",
            }
            self.assertFalse(state_store.is_slot_handled(state, slot["slotKey"]))
            state_store.record_slot(
                state,
                slot["slotKey"],
                "published",
                reason="ok",
                slot=slot,
                now_iso="2026-12-21T06:00:00+00:00",
                origin="auto",
                channel="main",
                post_id="p1",
            )
            self.assertTrue(state_store.is_slot_handled(state, slot["slotKey"]))
            existing = state["slots"][slot["slotKey"]]
            self.assertEqual(existing["status"], "published")
            self.assertEqual(existing["label"], "mon_morning")
            state_store.save_state(path, state)
            reloaded = state_store.load_state(path)
            self.assertTrue(state_store.is_slot_handled(reloaded, slot["slotKey"]))

    def test_append_published_post_dedup(self):
        config = load_config()
        state = state_store.load_state(Path("/nonexistent/state.json"))
        post = {
            "should_post": True,
            "rubric": "market_fintech",
            "topic_fingerprint": "Банки внедряют ИИ",
            "source_urls": ["https://example.com/news"],
            "signal_score": 77,
        }
        state_store.append_published_post(
            state, config, post, "2026-12-21T06:00:00+00:00", slot={"slotKey": "slot-1"}
        )
        state_store.append_published_post(
            state, config, post, "2026-12-21T06:05:00+00:00", slot={"slotKey": "slot-1"}
        )
        matching = [p for p in state["publishedPosts"] if p.get("slotKey") == "slot-1"]
        self.assertEqual(len(matching), 1)
        self.assertEqual(state["publishedPosts"][-1]["publishedAt"], "2026-12-21T06:05:00+00:00")


class PanelStoreTests(unittest.TestCase):
    def test_manual_draft_enrichment_and_schedule(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        state = state_store.load_state(Path("/nonexistent/state.json"))
        store = panel_store.load_store(Path("/nonexistent/store.json"))
        created = control.action_create_manual(
            {
                "headline": "Тестовая новость",
                "text": "Первая строка\n\nВторая строка",
                "rubric": "market_fintech",
                "visualFormat": "plain_text",
            },
            config=load_config(),
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(created["status"], "draft")
        self.assertEqual(created["post"]["rubric"], "market_fintech")
        self.assertIn("Первая строка", created["post"]["post_html"])
        self.assertTrue(created["history"])
        self.assertEqual(created["history"][-1]["status"], "draft")
        self.assertEqual(len(store["items"]), 1)

        enriched = panel_store.enrich_item(
            created,
            now=now,
            published=panel_store.published_fingerprints(state),
        )
        self.assertEqual(enriched["status"], "draft")
        self.assertTrue(enriched["statusLabel"])
        self.assertEqual(enriched["relevance"]["level"], "actual")
        self.assertTrue(enriched["relevance"]["relevant"])

        schedule = panel_store.schedule_overview(state, store, now=now)
        self.assertTrue(schedule)
        self.assertTrue(any(slot["slot_key"].endswith("mon_morning") for slot in schedule))

    def test_relevance_levels_and_duplicate_stale(self):
        base = {
            "id": "rel-1",
            "status": "draft",
            "createdAt": "2026-12-21T00:00:00+00:00",
            "post": {"topic_fingerprint": "Тема для проверки"},
            "headline": "Тема для проверки",
        }
        actual = panel_store.relevance_for(base, now=datetime.fromisoformat("2026-12-21T10:00:00+00:00"))
        self.assertEqual(actual["level"], "actual")
        aging = panel_store.relevance_for(base, now=datetime.fromisoformat("2026-12-21T20:00:00+00:00"))
        self.assertEqual(aging["level"], "aging")
        stale = panel_store.relevance_for(base, now=datetime.fromisoformat("2026-12-23T12:00:00+00:00"))
        self.assertEqual(stale["level"], "stale")
        self.assertFalse(stale["relevant"])

        duplicate = panel_store.relevance_for(
            base,
            now=datetime.fromisoformat("2026-12-21T01:00:00+00:00"),
            published={"тема для проверки"},
        )
        self.assertEqual(duplicate["level"], "stale")
        self.assertFalse(duplicate["relevant"])


class ControlActionTests(unittest.TestCase):
    def _memory(self):
        return (
            state_store.load_state(Path("/nonexistent/state.json")),
            panel_store.load_store(Path("/nonexistent/store.json")),
        )

    def test_manual_queue_edit_unqueue_skip_remove(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        state, store = self._memory()

        created = control.action_create_manual(
            {
                "headline": "Заголовок",
                "text": "Текст",
                "rubric": "market_fintech",
                "visualFormat": "plain_text",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )
        item_id = created["item"]["id"]
        edited = control.action_edit_item(
            {"itemId": item_id, "headline": "Новый заголовок", "text": "Новый текст"},
            config=config,
            state=state,
            store=store,
            now=now,
        )
        self.assertEqual(edited["item"]["headline"], "Новый заголовок")
        self.assertIn("Новый текст", edited["item"]["post"]["post_html"])

        queued = control.action_queue_item(
            {"itemId": item_id}, config=config, state=state, store=store, now=now
        )
        self.assertEqual(queued["item"]["status"], "queued")
        self.assertEqual(queued["item"]["slotKey"], "2026-12-21:mon_morning")

        unqueued = control.action_unqueue_item(
            {"itemId": item_id}, config=config, store=store, now=now
        )
        self.assertEqual(unqueued["item"]["status"], "draft")
        self.assertNotIn("slotKey", unqueued["item"])

        control.action_queue_item(
            {"itemId": item_id}, config=config, state=state, store=store, now=now
        )
        skipped = control.action_skip_item(
            {"itemId": item_id, "reason": "Не подходит"},
            config=config,
            state=state,
            store=store,
            now=now,
        )
        self.assertEqual(skipped["item"]["status"], "skipped")
        self.assertEqual(state["slots"]["2026-12-21:mon_morning"]["status"], "skipped")
        removed = control.action_remove_item(
            {"itemId": item_id}, config=config, store=store
        )
        self.assertTrue(removed["ok"])
        self.assertEqual(store["items"], [])

    def test_manual_queue_with_explicit_slot_and_conflict(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        state, store = self._memory()
        first = control.action_create_manual(
            {"headline": "A", "text": "A", "target": "queue", "slotKey": "2026-12-21:mon_morning"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(first["status"], "queued")
        second = control.action_create_manual(
            {"headline": "B", "text": "B"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        with self.assertRaises(control.ControlError):
            control.action_queue_item(
                {"itemId": second["id"], "slotKey": "2026-12-21:mon_morning"},
                config=config,
                state=state,
                store=store,
                now=now,
            )

    def test_tick_expires_stale_queue_item(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "A", "text": "A", "target": "queue", "slotKey": "2026-12-21:mon_morning"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)
            late = datetime.fromisoformat("2026-12-21T12:00:00+00:00")
            result = control.run_action(
                "action_tick",
                {},
                config=config,
                config_path=BOT_DIR / "config.json",
                state_path=state_path,
                store_path=store_path,
                now=late,
            )
            self.assertIn(created["id"], result["expired"])
            saved = panel_store.load_store(store_path)
            item = panel_store.find_item(saved, created["id"])
            self.assertEqual(item["status"], "skipped")
            self.assertIn("истёк", item["statusReason"])

    def test_publish_preserves_publisher_state_update(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "Ручной пост", "text": "Текст", "visualFormat": "plain_text"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)

            def fake_run(cmd, timeout=300, env=None):
                if str(cmd[1]).endswith("publisher.py"):
                    publisher_state_path = Path(cmd[cmd.index("--state") + 1])
                    publisher_state = state_store.load_state(publisher_state_path)
                    publisher_state["publishedPosts"].append(
                        {"id": created["id"], "slotKey": "publisher-marker"}
                    )
                    publisher_state["slots"]["publisher-marker"] = {
                        "slotKey": "publisher-marker",
                        "status": "published",
                    }
                    state_store.save_state(publisher_state_path, publisher_state)
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                raise AssertionError(cmd)

            with mock.patch.object(control, "_run", side_effect=fake_run):
                result = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(result["ok"])
            saved_state = state_store.load_state(state_path)
            self.assertIn("publisher-marker", saved_state["slots"])
            self.assertEqual(saved_state["publishedPosts"][0]["id"], created["id"])
            saved_store = panel_store.load_store(store_path)
            saved_item = panel_store.find_item(saved_store, created["id"])
            self.assertEqual(saved_item["status"], "published")

    def test_publish_passes_media_metadata_to_publisher(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "Видео", "text": "Текст", "visualFormat": "video_chart"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            item = panel_store.find_item(store, created["id"])
            item["media"] = {
                "asset_id": "12345",
                "type": "video",
                "mime": "video/mp4",
                "name": "clip.mp4",
                "size": 1024,
            }
            panel_store.save_store(store_path, store, now)

            captured = {}

            def fake_run(cmd, timeout=300, env=None):
                post_path = Path(cmd[cmd.index("--post") + 1])
                captured["post"] = json.loads(post_path.read_text(encoding="utf-8"))
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_run):
                result = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(result["ok"])
            self.assertEqual(captured["post"]["media"]["asset_id"], "12345")
            self.assertEqual(captured["post"]["media"]["mime"], "video/mp4")
            self.assertEqual(captured["post"]["media"]["type"], "video")

    def test_publish_dry_run_keeps_item_and_state(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "Тест", "text": "Текст", "visualFormat": "plain_text"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)
            with mock.patch.object(
                control, "_run", return_value=subprocess.CompletedProcess([], 0, "", "")
            ), mock.patch.dict(os.environ, {"DRY_RUN": "true"}):
                result = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(result["dryRun"])
            saved_store = panel_store.load_store(store_path)
            saved_item = panel_store.find_item(saved_store, created["id"])
            self.assertEqual(saved_item["status"], "draft")
            saved_state = state_store.load_state(state_path)
            self.assertEqual(saved_state["publishedPosts"], [])

    def test_preflight_runs_without_requests_installed(self):
        with tempfile.TemporaryDirectory() as tmp:
            output_path = Path(tmp) / "github-output.txt"
            code = (
                "import sys\n"
                "sys.modules['requests'] = None\n"
                f"sys.path.insert(0, {str(BOT_DIR)!r})\n"
                "out = sys.argv[1]\n"
                "sys.argv = ['control.py', '--preflight', '--github-output', out]\n"
                "import control\n"
                "raise SystemExit(control.main())\n"
            )
            env = dict(os.environ)
            env.pop("GITHUB_EVENT_PATH", None)
            env.update(
                {
                    "PANEL_EVENT": "final_panel_action",
                    "PANEL_ACTION": "generate_proposals",
                    "PANEL_PAYLOAD": json.dumps({"action": "generate_proposals", "count": 3}),
                }
            )
            result = subprocess.run(
                [sys.executable, "-c", code, str(output_path)],
                capture_output=True,
                text=True,
                env=env,
                cwd=str(ROOT),
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            output = output_path.read_text(encoding="utf-8")
            self.assertIn("should_run=true", output)
            self.assertIn("needs_llm=true", output)
            self.assertIn("needs_telegram=false", output)

    def test_generate_proposals_skips_duplicate_topics(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            existing = control.action_create_manual(
                {"headline": "Тема A", "text": "A", "visualFormat": "plain_text"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            existing_post = existing["post"]
            existing_post["topic_fingerprint"] = "Тема A"
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)

            posts = iter(
                [
                    {
                        "should_post": True,
                        "post_html": "<b>Дубль</b>",
                        "topic_fingerprint": "Тема A",
                        "cover": {"headline": "Тема A"},
                        "rubric": "market_fintech",
                        "source_urls": [],
                    },
                    {
                        "should_post": True,
                        "post_html": "<b>Новое</b>",
                        "topic_fingerprint": "Тема B",
                        "cover": {"headline": "Тема B"},
                        "rubric": "market_fintech",
                        "source_urls": [],
                    },
                ]
            )
            with mock.patch.object(control, "collect_candidates", return_value={}), mock.patch.object(
                control, "generate_post_file", side_effect=lambda *args, **kwargs: next(posts)
            ):
                result = control.run_action(
                    "generate_proposals",
                    {"count": 1, "action": "generate_proposals"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(result["ok"])
            self.assertEqual(len(result["items"]), 1)
            self.assertEqual(result["items"][0]["headline"], "Тема B")
            saved_store = panel_store.load_store(store_path)
            self.assertEqual(len(saved_store["items"]), 2)

    def test_generate_post_file_bypasses_signal_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            output = root / "post.json"
            captured = {}

            def fake_run(cmd, timeout=300, env=None):
                captured.update(env or {})
                output.write_text(
                    json.dumps(
                        {
                            "should_post": True,
                            "post_html": "<b>Пост</b>",
                            "topic_fingerprint": "Тема",
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_run):
                post = control.generate_post_file(
                    root / "candidates.json",
                    output,
                    config_path=BOT_DIR / "config.json",
                    state_path=root / "state.json",
                )
            self.assertTrue(post["should_post"])
            self.assertEqual(captured.get("FINAL_SIGNAL_GATE_BYPASS"), "1")

    def test_preflight_flags_and_event_resolution(self):
        args = SimpleNamespace(
            event="",
            payload="",
            action="",
            item_id="",
            request_id="",
            target="",
            channel="",
            model="",
        )
        tick = control.preflight("final_panel_tick", {}, "action_tick", args)
        self.assertTrue(tick["should_run"])
        self.assertTrue(tick["needs_telegram"])
        self.assertFalse(tick["needs_llm"])
        self.assertFalse(tick["needs_media"])
        self.assertEqual(tick["event"], "final_panel_tick")

        llm = control.preflight(
            "final_panel_action", {"action": "ai_edit"}, "ai_edit", args
        )
        self.assertTrue(llm["needs_llm"])
        self.assertFalse(llm["needs_telegram"])
        self.assertFalse(llm["needs_media"])

        video = control.preflight(
            "final_panel_action", {"action": "regenerate_video"}, "regenerate_video", args
        )
        self.assertTrue(video["needs_llm"])
        self.assertTrue(video["needs_media"])
        self.assertFalse(video["needs_telegram"])

        publish = control.preflight(
            "final_panel_action", {"action": "publish_now"}, "publish_now", args
        )
        self.assertTrue(publish["needs_media"])
        self.assertTrue(publish["needs_telegram"])
        self.assertFalse(publish["needs_llm"])

        refresh = control.preflight("final_panel_action", {"action": "refresh"}, "refresh", args)
        self.assertFalse(refresh["should_run"])

        unknown = control.preflight("final_panel_action", {"action": "nope"}, "nope", args)
        self.assertFalse(unknown["should_run"])
        self.assertIn("unknown_action", unknown["reason"])

        env = {
            "PANEL_EVENT": "final_panel_action",
            "PANEL_ACTION": "ai_edit",
            "PANEL_PAYLOAD": json.dumps(
                {"payload": json.dumps({"itemId": "post-1", "instruction": "fix"}), "item_id": "post-1"}
            ),
        }
        with mock.patch.dict(os.environ, env, clear=False):
            event, payload, action = control.resolve_event(args)
        self.assertEqual(event, "final_panel_action")
        self.assertEqual(action, "ai_edit")
        self.assertEqual(payload["itemId"], "post-1")
        self.assertEqual(payload["instruction"], "fix")

    def test_update_settings_and_cleanup_media_uses_vault(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            result = control.run_action(
                "update_settings",
                {"settings": {"autopostEnabled": False, "highlightThreshold": 72}},
                config=config,
                config_path=BOT_DIR / "config.json",
                state_path=state_path,
                store_path=store_path,
                now=now,
            )
            self.assertTrue(result["ok"])
            saved = panel_store.load_store(store_path)
            self.assertFalse(saved["settings"]["autopostEnabled"])
            self.assertEqual(saved["settings"]["highlightThreshold"], 72)

        self.assertEqual(control.MEDIA_RELEASE_TAG, "final-media-vault")
        self.assertEqual(control.MEDIA_ORPHAN_DAYS, 14)
        self.assertEqual(control.MEDIA_MAX_IMAGE_BYTES, 10 * 1024 * 1024)
        self.assertEqual(control.MEDIA_MAX_VIDEO_BYTES, 25 * 1024 * 1024)


class WorkflowAndBackendTests(unittest.TestCase):
    def _workflow(self, name: str):
        path = ROOT / ".github" / "workflows" / name
        return yaml.safe_load(path.read_text(encoding="utf-8")), path.read_text(encoding="utf-8")

    def test_control_workflow_yaml(self):
        workflow, raw = self._workflow("final-control.yml")
        triggers = workflow[True]
        self.assertNotIn("schedule", triggers)
        self.assertIn("workflow_dispatch", triggers)
        for key in ("action", "item_id", "request_id", "payload", "target", "channel", "model"):
            self.assertIn(key, triggers["workflow_dispatch"]["inputs"])
        self.assertEqual(workflow["concurrency"]["group"], "final-fintech-pipeline")
        self.assertIs(workflow["concurrency"]["cancel-in-progress"], False)

        jobs = workflow["jobs"]
        for job_name in ("preflight", "control", "publish", "notify_failure"):
            self.assertIn(job_name, jobs)
            self.assertEqual(jobs[job_name]["runs-on"], "ubuntu-24.04")

        preflight = jobs["preflight"]
        preflight_steps = preflight["steps"]
        self.assertTrue(
            any("--preflight" in str(s.get("run", "")) for s in preflight_steps)
        )
        preflight_env = next(s for s in preflight_steps if "--preflight" in str(s.get("run", ""))).get("env", {})
        self.assertEqual(preflight_env.get("PANEL_EVENT"), "final_panel_action")

        control_text = json.dumps(jobs["control"], ensure_ascii=False)
        self.assertNotIn("TG_BOT_TOKEN", control_text)
        self.assertNotIn("TG_CHANNEL_ID", control_text)
        self.assertNotIn("TG_TEST_CHANNEL_ID", control_text)
        self.assertIn("needs_telegram != 'true'", str(jobs["control"].get("if", "")))

        publish_text = json.dumps(jobs["publish"], ensure_ascii=False)
        self.assertIn("TG_BOT_TOKEN", publish_text)
        self.assertIn("needs_telegram == 'true'", str(jobs["publish"].get("if", "")))

        for job_name, job in jobs.items():
            for step in job.get("steps", []):
                step_text = json.dumps(step, ensure_ascii=False)
                if "TG_BOT_TOKEN" in step_text:
                    self.assertIn(job_name, ("publish", "notify_failure"))
                    self.assertIn(
                        step.get("name"),
                        ("Publish panel action", "Notify failure in test channel"),
                    )
                if "[skip ci]" in step_text:
                    self.assertIn("fintech_bot/state.json", step_text)
                    self.assertIn("fintech_bot/panel_store.json", step_text)
                    self.assertNotIn("final_panel.json", step_text)

        for marker in ("final_panel.json", "PANEL_WORKER_URL", "MODERATION_"):
            self.assertNotIn(marker, raw)

    def test_analytics_and_longread_workflows(self):
        analytics, _ = self._workflow("final-analytics.yml")
        self.assertEqual([x["cron"] for x in analytics[True]["schedule"]], ["17 19 * * 0"])
        self.assertEqual(analytics["jobs"]["analytics"]["runs-on"], "ubuntu-24.04")
        self.assertNotIn("TG_BOT_TOKEN", json.dumps(analytics, ensure_ascii=False))

        longread, _ = self._workflow("final-longread.yml")
        self.assertEqual([x["cron"] for x in longread[True]["schedule"]], ["17 15 * * 5"])
        self.assertEqual(longread["jobs"]["draft"]["runs-on"], "ubuntu-24.04")

    def test_api_backend_contract(self):
        api_dir = ROOT / "functions" / "api" / "final"
        for name in ("_shared.js", "auth.js", "state.js", "action.js", "runs.js", "media.js"):
            self.assertTrue((api_dir / name).is_file(), name)
        shared = (api_dir / "_shared.js").read_text(encoding="utf-8")
        auth = (api_dir / "auth.js").read_text(encoding="utf-8")
        action = (api_dir / "action.js").read_text(encoding="utf-8")
        media = (api_dir / "media.js").read_text(encoding="utf-8")
        runs = (api_dir / "runs.js").read_text(encoding="utf-8")
        state = (api_dir / "state.js").read_text(encoding="utf-8")

        for marker in (
            "final_session",
            "24 * 60 * 60",
            "HttpOnly",
            "Secure",
            "SameSite=Lax",
            "timingSafeEqual",
            "return json({ error: 'Unauthorized' }, 401)",
            "final-media-vault",
            "10 * 1024 * 1024",
            "25 * 1024 * 1024",
            "MEDIA_ORPHAN_DAYS = 14",
            "res.status === 409 || res.status === 422",
            "[skip ci]",
            "actions/workflows/",
        ):
            self.assertIn(marker, shared, marker)

        for marker in (
            "onRequestGet",
            "onRequestPost",
            "onRequestDelete",
            "logout === true",
            "Invalid password",
            "authenticated: true",
            "Set-Cookie",
            "sessionCookieHeader",
        ):
            self.assertIn(marker, auth, marker)

        for source, name in ((state, "state.js"), (action, "action.js"), (runs, "runs.js"), (media, "media.js")):
            self.assertIn("requireSession", source, name)

        for marker in (
            "HEAVY_ACTIONS",
            "IMMEDIATE_ACTIONS",
            "generate_proposals",
            "ai_edit",
            "regenerate_text",
            "regenerate_cover",
            "regenerate_video",
            "publish_now",
            "dispatchWorkflow(env, 'final-control.yml'",
            "dispatched: true",
            "request_id: requestId",
        ):
            self.assertIn(marker, action, marker)

        self.assertIn("final-control.yml/runs", runs)
        for marker in (
            "Range",
            "Accept-Ranges",
            "206",
            "416",
            "cleanupOrphanAssets",
            "MEDIA_ORPHAN_DAYS",
            "onRequestPost",
            "onRequestGet",
            "redirect: 'manual'",
        ):
            self.assertIn(marker, media, marker)

    def test_removed_worker_and_legacy_artifacts(self):
        self.assertFalse((ROOT / "cloudflare" / "final_moderation_worker").exists())
        self.assertFalse((ROOT / "final_panel.json").exists())
        self.assertFalse((BOT_DIR / "panel_media").exists())
        self.assertNotIn("PANEL_WORKER_URL", (ROOT / "index.html").read_text(encoding="utf-8"))
        self.assertNotIn("final_panel.json", (ROOT / "index.html").read_text(encoding="utf-8"))

    def test_ui_app_shell_and_sanitizer(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        css = (ROOT / "assets" / "app.css").read_text(encoding="utf-8")
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        self.assertIn('href="assets/app.css"', html)
        self.assertIn('src="assets/panel.js"', html)
        self.assertNotIn("<style", html.lower())
        script_tags = re.findall(r"<script[^>]*>", html, re.I)
        self.assertTrue(script_tags)
        for tag in script_tags:
            self.assertIn("src=", tag)
        self.assertNotIn('id="final-panel"', html)
        self.assertIn('id="ai-chat"', html)
        for screen in (
            "agent",
            "final/login",
            "final/overview",
            "final/proposals",
            "final/queue",
            "final/composer",
            "final/history",
            "final/settings",
        ):
            self.assertIn(f'data-screen="{screen}"', html, screen)
        for route in (
            "#/agent",
            "#/final/overview",
            "#/final/proposals",
            "#/final/queue",
            "#/final/composer",
            "#/final/history",
            "#/final/settings",
        ):
            self.assertIn(route, html, route)
        for token in ("#0d1117", "#f8fafc", "#D9533F"):
            self.assertIn(token.lower(), css.lower(), token)
        for marker in (
            "sanitizeTelegramHtml",
            "DOMParser",
            "javascript:",
            "onerror",
            "uploadMediaFile",
            "parseHash",
            "4096",
            "1000",
            "dragover",
            "final/login",
            "final-overview",
        ):
            self.assertIn(marker, panel, marker)

    def test_planner_window_and_early_constants(self):
        self.assertEqual(planner.WINDOW_MINUTES, 360)
        self.assertEqual(planner.EARLY_MINUTES, 20)
        self.assertEqual(planner.ANTI_BURST_MINUTES, 150)


if __name__ == "__main__":
    unittest.main(verbosity=2)
