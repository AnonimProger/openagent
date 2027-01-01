#!/usr/bin/env python3
"""Offline tests for FinAl Studio backend (Pages Functions) and workflows."""

from __future__ import annotations

import base64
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
import publish_gate  # noqa: E402
import publisher  # noqa: E402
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


class PublishGateTests(unittest.TestCase):
    def test_manual_post_without_verification_data_is_allowed(self):
        result = publish_gate.evaluate(
            {"should_post": True, "post_html": "<b>Ручной пост</b>"}, {}
        )
        self.assertTrue(result["ok"])
        self.assertFalse(result["blocked"])

    def test_verifier_failure_blocks_unless_fail_open(self):
        post = {
            "verifier_passed": False,
            "verifier_errors": ["GROUNDING: число не найдено"],
            "verifier_report": {
                "passed": False,
                "errors": [{"code": "GROUNDING", "message": "число не найдено"}],
            },
        }
        blocked = publish_gate.evaluate(post, {"verifier": {"failOpen": False}})
        self.assertFalse(blocked["ok"])
        self.assertTrue(blocked["blocked"])
        self.assertFalse(blocked["failOpen"])
        self.assertIn("VERIFIER_FAILED", [e["code"] for e in blocked["errors"]])
        self.assertIn("quality_gate", blocked["reason"])

        fail_open = publish_gate.evaluate(post, {"verifier": {"failOpen": True}})
        self.assertTrue(fail_open["ok"])
        self.assertFalse(fail_open["blocked"])
        self.assertTrue(fail_open["failOpen"])
        self.assertTrue(fail_open["errors"])
        self.assertEqual(fail_open["warnings"][0]["code"], "VERIFIER_FAIL_OPEN")

    def test_nli_refuted_blocks_even_when_report_passed_absent(self):
        post = {
            "verifier_report": {
                "nli": {"verdict": "REFUTED", "reason": "противоречит источнику"}
            }
        }
        blocked = publish_gate.evaluate(post, {"verifier": {"failOpen": False}})
        self.assertFalse(blocked["ok"])
        self.assertIn("NLI_REFUTED", [e["code"] for e in blocked["errors"]])
        self.assertIn("NLI_REFUTED", blocked["reason"])

        fail_open = publish_gate.evaluate(post, {"verifier": {"failOpen": True}})
        self.assertTrue(fail_open["ok"])
        self.assertTrue(fail_open["errors"])

    def test_nli_supported_insufficient_or_skipped_is_not_blocked(self):
        for nli in (
            {"verdict": "SUPPORTED", "passed": True},
            {"verdict": "INSUFFICIENT_INFO"},
            {"verdict": "nli_skipped", "passed": True, "skipped": True},
        ):
            result = publish_gate.evaluate(
                {"verifier_report": {"passed": True, "nli": nli}}, {}
            )
            self.assertTrue(result["ok"], nli)


class DiagnosticsTests(unittest.TestCase):
    def test_state_and_panel_diagnostics_scrub_tokens_and_count(self):
        state = state_store.ensure_state({})
        state_store.record_diagnostic(
            state,
            "publisher",
            {"error": "https://api.telegram.org/bot123456:SECRET_TOKEN/sendMessage"},
            now_iso="2026-12-21T06:00:00+00:00",
        )
        state_store.record_diagnostic(
            state,
            "publisher_plain",
            {"error": "bot123456:SECRET_TOKEN failed"},
            now_iso="2026-12-21T06:00:01+00:00",
            counter="publish_errors",
        )
        dumped = json.dumps(state, ensure_ascii=False)
        self.assertNotIn("SECRET_TOKEN", dumped)
        self.assertIn("bot***", dumped)
        self.assertEqual(state["diagnostics"]["counters"]["publish_errors"], 1)

        store = panel_store.load_store(Path("/nonexistent/store.json"))
        now = datetime.fromisoformat("2026-12-21T06:00:00+00:00")
        panel_store.record_diagnostics(
            store, "action_tick", {"error": "bot123456:SECRET_TOKEN failed"}, now=now, counter="ticks"
        )
        first_dump = json.dumps(store, ensure_ascii=False)
        self.assertNotIn("SECRET_TOKEN", first_dump)
        self.assertIn("bot***", first_dump)
        panel_store.record_diagnostics(
            store, "action_tick", {"error": "ok"}, now=now, counter="ticks"
        )
        self.assertEqual(store["diagnostics"]["counters"]["ticks"], 2)
        self.assertNotIn("SECRET_TOKEN", json.dumps(store, ensure_ascii=False))
        self.assertEqual(store["diagnostics"]["action_tick"]["at"], now.isoformat())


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

    def test_queue_actions_clear_stale_diagnostics_and_edit_reschedule(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        state, store = self._memory()
        created = control.action_create_manual(
            {
                "headline": "Очередь",
                "text": "Текст",
                "target": "queue",
                "slotKey": "2026-12-21:mon_morning",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        created["queueState"] = "waiting"
        created["queueReason"] = "Ожидает слот"
        created["queueDeltaMinutes"] = -15
        edited = control.action_edit_item(
            {"itemId": created["id"], "scheduledFor": "2026-12-22T07:45:00+00:00"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(edited["status"], "queued")
        self.assertEqual(edited["scheduledFor"], "2026-12-22T07:45:00+00:00")
        for key in ("queueState", "queueReason", "queueDeltaMinutes"):
            self.assertNotIn(key, edited, key)

        edited["publishAttempts"] = 3
        edited["lastError"] = "Проверка качества не пройдена"
        edited["lastErrorAt"] = "2026-12-21T05:00:00+00:00"
        edited["errorType"] = "quality_gate"
        edited["qualityGate"] = {"ok": False, "reason": "verifier_passed=false"}
        edited["queueState"] = "unknown_slot"
        edited["queueReason"] = "Слот не найден"
        edited["queueDeltaMinutes"] = 120
        requeued = control.action_queue_item(
            {"itemId": created["id"], "scheduledFor": "2026-12-22T09:00:00+00:00"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(requeued["status"], "queued")
        self.assertEqual(requeued["publishAttempts"], 0)
        self.assertIsNone(requeued["lastError"])
        for key in (
            "lastErrorAt",
            "errorType",
            "qualityGate",
            "queueState",
            "queueReason",
            "queueDeltaMinutes",
        ):
            self.assertNotIn(key, requeued, key)

        requeued["queueState"] = "waiting"
        requeued["queueReason"] = "Ожидает слот"
        requeued["queueDeltaMinutes"] = -5
        unqueued = control.action_unqueue_item(
            {"itemId": created["id"]}, config=config, store=store, now=now
        )["item"]
        for key in ("queueState", "queueReason", "queueDeltaMinutes"):
            self.assertNotIn(key, unqueued, key)

        for payload in (
            {"headline": "Длинно", "text": "a" * 4097},
        ):
            with self.assertRaises(control.ControlError):
                control.action_create_manual(
                    payload, config=config, state=state, store=store, now=now
                )
        with self.assertRaises(control.ControlError):
            control.action_edit_item(
                {"itemId": created["id"], "text": "a" * 4097},
                config=config,
                state=state,
                store=store,
                now=now,
            )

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

    def test_publish_quality_gate_blocks_and_edit_unblocks(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "Непроверенный пост", "text": "Текст", "visualFormat": "plain_text"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            item = panel_store.find_item(store, created["id"])
            item["verifier_passed"] = False
            item["post"]["verifier_passed"] = False
            item["verifier_errors"] = ["GROUNDING: число не найдено"]
            item["post"]["verifier_errors"] = list(item["verifier_errors"])
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)

            calls = []

            def fake_fail(cmd, timeout=300, env=None):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_fail):
                with self.assertRaises(control.PublishBlockedError):
                    control.run_action(
                        "publish_now",
                        {"itemId": created["id"], "target": "main"},
                        config=config,
                        config_path=BOT_DIR / "config.json",
                        state_path=state_path,
                        store_path=store_path,
                        now=now,
                    )
            self.assertEqual(calls, [])
            saved = panel_store.load_store(store_path)
            saved_item = panel_store.find_item(saved, created["id"])
            self.assertEqual(saved_item["status"], "failed")
            self.assertEqual(saved_item["errorType"], "quality_gate")
            self.assertEqual(saved_item["publishAttempts"], 0)
            self.assertIn("Проверка качества", saved_item["lastError"])
            self.assertTrue(saved["diagnostics"]["last_publish_error"]["blocked"])
            self.assertEqual(
                saved["diagnostics"]["counters"]["publish_blocked"], 1
            )

            def fake_ok(cmd, timeout=300, env=None):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_ok):
                edited = control.run_action(
                    "edit_item",
                    {"itemId": created["id"], "text": "Исправленный текст"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
                self.assertNotIn("verifier_passed", edited["item"])
                self.assertNotIn("qualityGate", edited["item"])
                published = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(published["ok"])
            self.assertEqual(published["item"]["status"], "published")
            self.assertEqual(len(calls), 1)

            # failOpen=true allows a failed verification with warnings only.
            reopened = panel_store.find_item(store, created["id"])
            reopened["status"] = "failed"
            reopened["verifier_passed"] = False
            reopened["post"]["verifier_passed"] = False
            panel_store.save_store(store_path, store, now)
            relaxed = load_config()
            relaxed.setdefault("verifier", {})["failOpen"] = True
            with mock.patch.object(control, "_run", side_effect=fake_ok):
                result = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=relaxed,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(result["ok"])
            self.assertEqual(result["item"]["status"], "published")
            self.assertEqual(len(calls), 2)

    def test_publish_guard_idempotency_and_skipped_slot_override(self):
        now = datetime.fromisoformat("2026-12-21T05:30:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {"headline": "Уже опубликовано", "text": "Текст", "visualFormat": "plain_text"},
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            state["publishedPosts"].append(
                {
                    "id": created["id"],
                    "slotKey": "manual:" + created["id"],
                    "publishedAt": "2026-12-21T05:20:00+00:00",
                }
            )
            state_store.save_state(state_path, state)
            panel_store.save_store(store_path, store, now)

            calls = []

            def fake_ok(cmd, timeout=300, env=None):
                calls.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_ok):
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
            self.assertTrue(result.get("alreadyPublished"))
            self.assertEqual(calls, [])
            saved = panel_store.load_store(store_path)
            saved_item = panel_store.find_item(saved, created["id"])
            self.assertEqual(saved_item["status"], "published")
            self.assertEqual(saved_item["publishedAt"], "2026-12-21T05:20:00+00:00")
            self.assertEqual(
                saved["diagnostics"]["counters"]["publish_skipped_duplicate"], 1
            )

            queued = control.action_create_manual(
                {
                    "headline": "Конфликт слота",
                    "text": "Текст",
                    "target": "queue",
                    "slotKey": "2026-12-21:mon_morning",
                },
                config=config,
                state=state_store.load_state(state_path),
                store=store,
                now=now,
            )["item"]
            panel_store.save_store(store_path, store, now)
            state = state_store.load_state(state_path)
            state["publishedPosts"].append(
                {
                    "id": "other-post",
                    "slotKey": "2026-12-21:mon_morning",
                    "publishedAt": "2026-12-21T05:25:00+00:00",
                }
            )
            state["slots"]["2026-12-21:mon_morning"] = {
                "slotKey": "2026-12-21:mon_morning",
                "status": "published",
                "postId": "other-post",
            }
            state_store.save_state(state_path, state)
            with mock.patch.object(control, "_run", side_effect=fake_ok):
                with self.assertRaises(control.PublishBlockedError):
                    control.run_action(
                        "publish_now",
                        {"itemId": queued["id"], "target": "main"},
                        config=config,
                        config_path=BOT_DIR / "config.json",
                        state_path=state_path,
                        store_path=store_path,
                        now=now,
                    )
            self.assertEqual(calls, [])
            saved = panel_store.load_store(store_path)
            blocked_item = panel_store.find_item(saved, queued["id"])
            self.assertEqual(blocked_item["status"], "skipped")
            self.assertEqual(blocked_item["errorType"], "slot_conflict")
            self.assertIn("уже опубликован", blocked_item["lastError"])

            # A skipped slot is not "published": manual publish from the UI works.
            state = state_store.load_state(state_path)
            state["publishedPosts"] = [
                post
                for post in state["publishedPosts"]
                if post.get("id") != "other-post"
            ]
            state["slots"]["2026-12-21:mon_morning"] = {
                "slotKey": "2026-12-21:mon_morning",
                "status": "skipped",
            }
            state_store.save_state(state_path, state)
            with mock.patch.object(control, "_run", side_effect=fake_ok):
                override = control.run_action(
                    "publish_now",
                    {"itemId": queued["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(override["ok"])
            self.assertEqual(override["item"]["status"], "published")
            self.assertEqual(len(calls), 1)

    def test_due_queue_items_matches_planner_rules(self):
        now = datetime.fromisoformat("2026-12-21T05:30:00+00:00")
        state = {
            "slots": {
                "2026-12-21:held_custom": {
                    "slotKey": "2026-12-21:held_custom",
                    "status": "published",
                }
            }
        }

        def queued(item_id, **kwargs):
            return {"id": item_id, "status": "queued", **kwargs}

        store = {
            "items": [
                queued("known-no-time", slotKey="2026-12-21:mon_morning"),
                queued("future-known", slotKey="2026-12-21:mon_evening"),
                queued("unknown-no-time", slotKey="2099-01-01:future"),
                queued(
                    "unknown-with-time",
                    slotKey="2099-01-01:future",
                    scheduled_at="2026-12-21T05:00:00+00:00",
                ),
                queued("unassigned", createdAt="2026-12-21T01:00:00+00:00"),
                queued("handled", slotKey="2026-12-21:held_custom"),
                queued(
                    "stale-explicit",
                    slotKey="2026-12-21:mon_morning",
                    scheduledFor="2026-12-20T20:00:00+00:00",
                ),
            ]
        }
        due, expired = control.due_queue_items(store, state, now)
        due_ids = {item["id"] for item in due}
        expired_ids = {item["id"] for item in expired}
        self.assertIn("known-no-time", due_ids)
        self.assertIn("unknown-with-time", due_ids)
        self.assertIn("unassigned", due_ids)
        self.assertNotIn("future-known", due_ids)
        self.assertNotIn("unknown-no-time", due_ids)
        self.assertNotIn("handled", due_ids)
        self.assertNotIn("stale-explicit", due_ids)
        self.assertIn("handled", expired_ids)
        self.assertIn("stale-explicit", expired_ids)
        self.assertNotIn("unknown-no-time", expired_ids)

        chosen = planner.find_due_queue_item(state, store, now)
        self.assertIsNotNone(chosen)
        # Earlier explicit due time wins over later preset slot regardless of slot origin.
        self.assertEqual(chosen["id"], "unknown-with-time")
        self.assertEqual(due[0]["id"], "unknown-with-time")
        evaluation = planner.queue_item_evaluation(state, store["items"][2], now)
        self.assertEqual(evaluation["state"], "unknown_slot")

    def test_action_tick_persists_diagnostics_and_blocks_bad_quality(self):
        now = datetime.fromisoformat("2026-12-21T05:30:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            bad = control.action_create_manual(
                {
                    "headline": "Плохое качество",
                    "text": "Текст",
                    "target": "queue",
                    "slotKey": "2026-12-21:mon_morning",
                },
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            bad_live = panel_store.find_item(store, bad["id"])
            bad_live["verifier_passed"] = False
            bad_live["post"]["verifier_passed"] = False
            waiting = control.action_create_manual(
                {
                    "headline": "Поздний слот",
                    "text": "Текст",
                    "target": "queue",
                    "slotKey": "2026-12-21:mon_evening",
                },
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            store["items"].append(
                {
                    "id": "unknown-queued",
                    "status": "queued",
                    "origin": "manual",
                    "slotKey": "2099-01-01:future",
                    "headline": "Неизвестный слот",
                    "post": {"post_html": "<b>Текст</b>"},
                    "history": [],
                }
            )
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)

            with mock.patch.object(control, "_run", side_effect=AssertionError("must not publish")):
                result = control.run_action(
                    "action_tick",
                    {},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertFalse(result["ok"])
            self.assertIn(bad["id"], result["blocked"])
            self.assertTrue(result["errors"])
            self.assertEqual(result["diagnostics"]["counts"]["waiting"], 1)
            self.assertEqual(result["diagnostics"]["counts"]["unknown"], 1)

            saved = panel_store.load_store(store_path)
            bad_item = panel_store.find_item(saved, bad["id"])
            self.assertEqual(bad_item["status"], "failed")
            self.assertEqual(bad_item["errorType"], "quality_gate")
            self.assertIn("Проверка качества", bad_item["lastError"])
            waiting_item = panel_store.find_item(saved, waiting["id"])
            self.assertEqual(waiting_item["status"], "queued")
            self.assertEqual(waiting_item["queueState"], "waiting")
            self.assertIn("Ожидает", waiting_item["queueReason"])
            unknown_item = panel_store.find_item(saved, "unknown-queued")
            self.assertEqual(unknown_item["queueState"], "unknown_slot")
            self.assertEqual(saved["diagnostics"]["counters"]["ticks"], 1)
            tick_diag = saved["diagnostics"]["action_tick"]
            self.assertEqual(tick_diag["blocked"], [bad["id"]])
            self.assertTrue(
                any(event.get("status") == "failed" for event in bad_item["history"])
            )

            saved_state = state_store.load_state(state_path)
            self.assertEqual(saved_state["diagnostics"]["counters"]["ticks"], 1)
            self.assertIn("action_tick", saved_state["diagnostics"])

    def test_action_tick_publish_retries_and_success_diagnostics(self):
        now = datetime.fromisoformat("2026-12-21T05:30:00+00:00")
        config = load_config()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            store_path = root / "store.json"
            state = state_store.load_state(state_path)
            store = panel_store.load_store(store_path)
            created = control.action_create_manual(
                {
                    "headline": "Публикация",
                    "text": "Текст",
                    "target": "queue",
                    "slotKey": "2026-12-21:mon_morning",
                },
                config=config,
                state=state,
                store=store,
                now=now,
            )["item"]
            panel_store.save_store(store_path, store, now)
            state_store.save_state(state_path, state)

            def fake_fail(cmd, timeout=300, env=None):
                return subprocess.CompletedProcess(cmd, 1, "", "network down")

            for attempt in (1, 2, 3):
                with mock.patch.object(control, "_run", side_effect=fake_fail):
                    result = control.run_action(
                        "action_tick",
                        {},
                        config=config,
                        config_path=BOT_DIR / "config.json",
                        state_path=state_path,
                        store_path=store_path,
                        now=now,
                    )
                self.assertFalse(result["ok"])
                saved = panel_store.load_store(store_path)
                item = panel_store.find_item(saved, created["id"])
                self.assertEqual(item["publishAttempts"], attempt)
                self.assertIn("network down", item["lastError"])
                if attempt < 3:
                    self.assertEqual(item["status"], "queued")
                else:
                    self.assertEqual(item["status"], "failed")
                    self.assertIn("после 3 попыток", item["statusReason"])
                self.assertEqual(saved["diagnostics"]["action_tick"]["counts"]["errors"], 1)

            # A manual retry that succeeds resets queue markers and diagnostics.
            def fake_ok(cmd, timeout=300, env=None):
                return subprocess.CompletedProcess(cmd, 0, "", "")

            with mock.patch.object(control, "_run", side_effect=fake_ok):
                retry = control.run_action(
                    "publish_now",
                    {"itemId": created["id"], "target": "main"},
                    config=config,
                    config_path=BOT_DIR / "config.json",
                    state_path=state_path,
                    store_path=store_path,
                    now=now,
                )
            self.assertTrue(retry["ok"])
            saved = panel_store.load_store(store_path)
            item = panel_store.find_item(saved, created["id"])
            self.assertEqual(item["status"], "published")
            self.assertIsNone(item["lastError"])
            self.assertEqual(item["publishAttempts"], 0)
            self.assertNotIn("queueState", item)
            self.assertEqual(saved["diagnostics"]["counters"]["published"], 1)

    def test_blocked_publish_main_exits_zero_so_workflow_commits_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            output = root / "github_output.txt"
            argv = [
                "control.py",
                "--event",
                "final_panel_action",
                "--action",
                "publish_item",
                "--item-id",
                "item-1",
                "--state",
                str(root / "state.json"),
                "--store",
                str(root / "store.json"),
                "--config",
                str(BOT_DIR / "config.json"),
                "--github-output",
                str(output),
            ]
            with mock.patch.object(sys, "argv", argv), mock.patch.object(
                control,
                "run_action",
                side_effect=control.PublishBlockedError("quality_gate: NLI_REFUTED"),
            ):
                code = control.main()
            self.assertEqual(code, 0)
            self.assertIn("result=blocked", output.read_text(encoding="utf-8"))
            self.assertEqual(control.PublishBlockedError.__mro__[1], control.ControlError)

    def test_publisher_skips_duplicate_and_quality_before_telegram(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            post_path = root / "post.json"
            cover_path = root / "cover.png"
            candidates_path = root / "candidates.json"
            candidates_path.write_text("{}", encoding="utf-8")

            post = {
                "should_post": True,
                "rubric": "market_fintech",
                "post_html": "<b>Текст</b>",
                "modelUsed": "test",
            }
            post_path.write_text(json.dumps(post, ensure_ascii=False), encoding="utf-8")

            state = state_store.load_state(state_path)
            state["publishedPosts"].append(
                {"id": "dup-post", "slotKey": "slot-dup", "publishedAt": "2026-12-21T05:00:00+00:00"}
            )
            state_store.save_state(state_path, state)
            before = state_path.read_text(encoding="utf-8")
            argv = [
                "publisher.py",
                "--post",
                str(post_path),
                "--cover",
                str(cover_path),
                "--candidates",
                str(candidates_path),
                "--state",
                str(state_path),
                "--config",
                str(BOT_DIR / "config.json"),
            ]
            env = {
                "TARGET_CHANNEL": "main",
                "FINAL_POST_ID": "dup-post",
                "FINAL_SLOT_KEY": "slot-dup",
                "DRY_RUN": "false",
            }
            with mock.patch.object(sys, "argv", argv), mock.patch.dict(
                os.environ, env, clear=False
            ), mock.patch.object(publisher, "publish_to_telegram") as sender:
                code = publisher.main()
            self.assertEqual(code, 0)
            sender.assert_not_called()
            self.assertEqual(state_path.read_text(encoding="utf-8"), before)

            bad_post = {
                "should_post": True,
                "rubric": "market_fintech",
                "post_html": "<b>Текст</b>",
                "verifier_passed": False,
                "verifier_report": {
                    "passed": False,
                    "errors": [{"code": "GROUNDING", "message": "нет числа"}],
                },
            }
            post_path.write_text(json.dumps(bad_post, ensure_ascii=False), encoding="utf-8")
            state = state_store.load_state(state_path)
            state["publishedPosts"] = []
            state["slots"] = {}
            state_store.save_state(state_path, state)
            env.update(
                {
                    "FINAL_POST_ID": "bad-post",
                    "FINAL_SLOT_KEY": "2026-12-21:mon_morning",
                    "FINAL_SLOT_LABEL": "mon_morning",
                }
            )
            with mock.patch.object(sys, "argv", argv), mock.patch.dict(
                os.environ, env, clear=False
            ), mock.patch.object(publisher, "publish_to_telegram") as sender:
                code = publisher.main()
            self.assertEqual(code, 0)
            sender.assert_not_called()
            saved_state = state_store.load_state(state_path)
            self.assertEqual(saved_state["publishedPosts"], [])
            self.assertEqual(
                saved_state["slots"]["2026-12-21:mon_morning"]["status"], "skipped"
            )
            self.assertIn("quality_gate", saved_state["slots"]["2026-12-21:mon_morning"]["reason"])
            self.assertEqual(saved_state["diagnostics"]["last_skip"]["status"], "skipped")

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
            ) as run_mock, mock.patch.dict(os.environ, {"DRY_RUN": "true"}):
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
            self.assertEqual(run_mock.call_args.kwargs["env"]["DRY_RUN"], "true")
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

    def test_pages_function_edit_invalidates_stale_verification(self):
        action_path = str(ROOT / "functions" / "api" / "final" / "action.js")
        shared_path = str(ROOT / "functions" / "api" / "final" / "_shared.js")
        script = r"""
import { pathToFileURL } from 'node:url';
const [actionPath, sharedPath] = process.argv.slice(1);
const action = await import(pathToFileURL(actionPath).href);
const shared = await import(pathToFileURL(sharedPath).href);
const env = { ADMIN_SECRET: 'test-secret', GITHUB_OWNER: 'org', GITHUB_REPO: 'repo', GITHUB_BRANCH: 'main' };
const token = (await shared.createSessionToken(env)).token;
const makeStore = () => ({
  version: 1,
  updatedAt: null,
  settings: {},
  items: [{
    id: 'manual-1',
    status: 'failed',
    origin: 'manual',
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    headline: 'Старый заголовок',
    text: 'Старый текст',
    rubric: 'market_fintech',
    visualFormat: 'plain_text',
    errorType: 'quality_gate',
    lastError: 'Проверка качества не пройдена',
    qualityGate: { ok: false, reason: 'verifier_passed=false' },
    verifier_passed: false,
    verifier_errors: ['число не найдено'],
    verifier_report: { passed: false, errors: ['число не найдено'] },
    nli: { verdict: 'REFUTED' },
    post: {
      post_html: '<b>Старый текст</b>',
      rubric: 'market_fintech',
      visual_format: 'plain_text',
      verifier_passed: false,
      verifier_errors: ['число не найдено'],
      verifier_report: { passed: false, errors: ['число не найдено'] },
      nli: { verdict: 'REFUTED' },
      cover: { headline: 'Старый заголовок' }
    }
  }]
});
const config = { rubrics: [{ id: 'market_fintech', label: 'Рынок' }] };
const state = { seenUrls: [], telegramLastIds: {}, publishedPosts: [], slots: {} };
async function edit(payload) {
  const store = makeStore();
  let saved = null;
  globalThis.fetch = async (url, options = {}) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.split('/contents/')[1] || '');
    const method = options.method || 'GET';
    if (method === 'PUT') {
      const body = JSON.parse(options.body || '{}');
      saved = JSON.parse(Buffer.from(body.content || '', 'base64').toString('utf8'));
      return new Response(JSON.stringify({ content: { sha: 'new-sha' }, commit: { html_url: 'https://example.test/commit' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    const fixtures = {
      'fintech_bot/panel_store.json': store,
      'fintech_bot/state.json': state,
      'fintech_bot/config.json': config
    };
    if (Object.prototype.hasOwnProperty.call(fixtures, path)) {
      return new Response(JSON.stringify({
        content: Buffer.from(JSON.stringify(fixtures[path]), 'utf8').toString('base64'),
        encoding: 'base64',
        sha: 'fixture-sha'
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } });
  };
  const res = await action.onRequestPost({
    request: new Request('https://example.test/api/final/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': `final_session=${token}` },
      body: JSON.stringify(payload)
    }),
    env
  });
  return { status: res.status, body: await res.json(), saved };
}
const contentEdit = await edit({ action: 'edit_item', itemId: 'manual-1', text: 'Исправленный текст' });
const metadataEdit = await edit({ action: 'edit_item', itemId: 'manual-1', source_urls: ['https://example.test/source'] });
console.log(JSON.stringify({ contentEdit, metadataEdit }));
"""
        data = self._node_json(script, action_path, shared_path)
        self.assertEqual(data["contentEdit"]["status"], 200)
        self.assertTrue(data["contentEdit"]["body"]["ok"])
        edited = data["contentEdit"]["saved"]["items"][0]
        for key in ("verifier_passed", "verifier_errors", "verifier_report", "nli", "qualityGate", "errorType"):
            self.assertNotIn(key, edited, key)
            self.assertNotIn(key, edited["post"], key)
        self.assertIsNone(edited["lastError"])
        self.assertEqual(edited["post"]["post_html"], "Исправленный текст")

        metadata = data["metadataEdit"]["saved"]["items"][0]
        self.assertFalse(metadata["verifier_passed"])
        self.assertEqual(metadata["verifier_report"]["passed"], False)
        self.assertEqual(metadata["post"]["nli"]["verdict"], "REFUTED")
        self.assertEqual(metadata["errorType"], "quality_gate")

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
            "publishAttempts",
            "queueReason",
            "verifier_report",
            "Последняя ошибка",
            "final-diagnostics-list",
        ):
            self.assertIn(marker, panel, marker)
        self.assertIn(".final-diagnostics-list", css)

    def test_post_card_text_preview_can_expand(self):
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        css = (ROOT / "assets" / "app.css").read_text(encoding="utf-8")
        for marker in (
            "ITEM_TEXT_PREVIEW_LIMIT = 340",
            "function truncateItemText",
            "function itemTextHtml",
            "function toggleItemText",
            "expandedTextItems",
            "data-final-toggle-text",
            "aria-expanded",
            "Раскрыть текст",
            "Свернуть текст",
            "final-text-toggle",
        ):
            self.assertIn(marker, panel, marker)
        self.assertNotIn("String(item.text || item.textPreview || '').slice(0, 340)", panel)
        self.assertIn(".final-text-toggle", css)

    def _node_json(self, script: str, *args: str):
        result = subprocess.run(
            ["node", "--input-type=module", "-e", script, *args],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        self.assertTrue(lines, result.stderr)
        return json.loads(lines[-1])

    def _prepare_payload(self, env_overrides):
        workflow, _ = self._workflow("ai-agent.yml")
        step = next(
            s for s in workflow["jobs"]["attempt_1"]["steps"]
            if s.get("name") == "Prepare initial payload"
        )
        with tempfile.TemporaryDirectory() as tmp:
            output_file = Path(tmp) / "github_output.txt"
            env = os.environ.copy()
            env.update({
                "GITHUB_OUTPUT": str(output_file),
                "EVENT_NAME": "",
                "CLIENT_PAYLOAD": "{}",
                "INPUT_PROMPT": "",
                "INPUT_MODE": "",
                "INPUT_SELF_IMPROVE": "",
                "INPUT_REQUEST_ID": "",
                "INPUT_MODEL": "",
                "INPUT_AGENT": "",
                "INPUT_FORCE_UPGRADE": "",
            })
            env.update(env_overrides)
            raw_step = step["run"].strip()
            inline = re.search(r"node -e '(.*)'\s*$", raw_step, re.S)
            self.assertTrue(inline, raw_step[:80])
            result = subprocess.run(
                ["node", "-e", inline.group(1)],
                cwd=str(ROOT),
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
            )
            self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
            raw = output_file.read_text(encoding="utf-8")
        match = re.search(r"^payload_b64=(.+)$", raw, re.M)
        self.assertTrue(match, raw)
        import base64
        return json.loads(base64.b64decode(match.group(1)).decode("utf-8"))

    def test_ai_agent_workflow_self_improve_pipeline(self):
        workflow, raw = self._workflow("ai-agent.yml")
        triggers = workflow[True]
        self.assertEqual([item["cron"] for item in triggers["schedule"]], ["17 3 * * *"])
        self.assertIn("opencode-edit", triggers["repository_dispatch"]["types"])
        inputs = triggers["workflow_dispatch"]["inputs"]
        self.assertEqual(inputs["mode"]["default"], "chat")
        self.assertIn("self-improve", inputs["mode"]["options"])
        self.assertIn("selfImprove", inputs)
        self.assertEqual(inputs["selfImprove"]["type"], "boolean")
        jobs = workflow["jobs"]
        for job_name in ("attempt_1", "attempt_2", "attempt_3"):
            job = jobs[job_name]
            self.assertEqual(job["runs-on"], "ubuntu-latest")
            steps = job["steps"]
            names = [step.get("name") for step in steps]
            self.assertIn("Setup Python", names)
            self.assertIn("Install Python test dependencies", names)
            self.assertIn("Setup Node.js", names)
            python_step = next(s for s in steps if s.get("name") == "Setup Python")
            self.assertEqual(python_step["with"]["python-version"], "3.11")
            install_step = next(s for s in steps if s.get("name") == "Install Python test dependencies")
            self.assertIn("fintech_bot/requirements.txt", install_step["run"])
            run_step = next(s for s in steps if s.get("id") == "run")
            run_env = run_step["env"]
            self.assertEqual(run_env["SELF_IMPROVE_MAX_FIXES"], "1")
            self.assertEqual(run_env["SELF_IMPROVE_REVIEW"], "1")
            self.assertEqual(run_env["OPENCODE_REVIEW_AGENT"], "plan")
            self.assertIn("REVIEW_TIMEOUT_SEC", run_env)
            self.assertIn("node scripts/agent-runner.mjs", run_step["run"])
        self.assertNotIn("AGENT_SYSTEM_SUFFIX", raw)
        self.assertNotIn("TG_BOT_TOKEN", raw)
        self.assertNotIn("TG_CHANNEL_ID", raw)
        self.assertNotIn("TG_TEST_CHANNEL_ID", raw)
        self.assertNotIn("ADMIN_SECRET", raw)

    def test_ai_agent_workflow_payload_routing(self):
        daily = self._prepare_payload({"EVENT_NAME": "schedule"})
        self.assertEqual(daily["mode"], "edit")
        self.assertTrue(daily["selfImprove"])
        self.assertEqual(daily["prompt"], "")
        self.assertEqual(daily["source"], "daily-schedule")
        self.assertTrue(daily["requestId"].startswith("daily-self-improve-"))

        manual = self._prepare_payload({
            "EVENT_NAME": "workflow_dispatch",
            "INPUT_MODE": "self-improve",
            "INPUT_PROMPT": "Добавь полезную проверку",
        })
        self.assertEqual(manual["mode"], "edit")
        self.assertTrue(manual["selfImprove"])
        self.assertEqual(manual["prompt"], "Добавь полезную проверку")

        manual_empty = self._prepare_payload({
            "EVENT_NAME": "workflow_dispatch",
            "INPUT_MODE": "self-improve",
            "INPUT_SELF_IMPROVE": "true",
        })
        self.assertTrue(manual_empty["selfImprove"])
        self.assertEqual(manual_empty["mode"], "edit")

        chat = self._prepare_payload({
            "EVENT_NAME": "workflow_dispatch",
            "INPUT_MODE": "chat",
            "INPUT_PROMPT": "Как устроен проект?",
        })
        self.assertEqual(chat["mode"], "chat")
        self.assertFalse(chat.get("selfImprove"))

        self_improve_chat = self._prepare_payload({
            "EVENT_NAME": "workflow_dispatch",
            "INPUT_MODE": "chat",
            "INPUT_PROMPT": "Как устроен проект?",
            "INPUT_SELF_IMPROVE": "true",
        })
        self.assertEqual(self_improve_chat["mode"], "chat")
        self.assertFalse(self_improve_chat.get("selfImprove"))
        self.assertNotIn("source", self_improve_chat)

        dispatched = self._prepare_payload({
            "EVENT_NAME": "repository_dispatch",
            "CLIENT_PAYLOAD": json.dumps({
                "prompt": "Системное изменение",
                "mode": "self-improve",
                "requestId": "req-dispatch-1",
            }, ensure_ascii=False),
        })
        self.assertEqual(dispatched["mode"], "edit")
        self.assertTrue(dispatched["selfImprove"])
        self.assertEqual(dispatched["requestId"], "req-dispatch-1")

        dispatched_chat = self._prepare_payload({
            "EVENT_NAME": "repository_dispatch",
            "CLIENT_PAYLOAD": json.dumps({
                "prompt": "Обычный вопрос",
                "mode": "chat",
                "selfImprove": True,
            }, ensure_ascii=False),
        })
        self.assertEqual(dispatched_chat["mode"], "chat")
        self.assertFalse(dispatched_chat.get("selfImprove"))

    def test_self_improve_api_and_ui_routing(self):
        shared = (ROOT / "functions" / "api" / "_shared.js").read_text(encoding="utf-8")
        agent = (ROOT / "functions" / "api" / "agent.js").read_text(encoding="utf-8")
        status = (ROOT / "functions" / "api" / "status.js").read_text(encoding="utf-8")
        commits = (ROOT / "functions" / "api" / "commits.js").read_text(encoding="utf-8")
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        css = (ROOT / "assets" / "app.css").read_text(encoding="utf-8")

        for marker in (
            "export function isSelfImproveMode",
            "export function detectSelfImproveIntent",
            "АВТОНОМНОЕ УЛУЧШЕНИЕ СИСТЕМЫ",
            "Запрещено изменять код проекта",
        ):
            self.assertIn(marker, shared, marker)
        for marker in (
            "isSelfImproveMode(body.mode)",
            "payload.selfImprove = true",
            "selfImprove: requestedSelfImprove",
        ):
            self.assertIn(marker, agent, marker)
        self.assertNotIn("detectSelfImproveIntent(prompt)", agent)
        for marker in (
            "function pipelineFields",
            "fields.selfImprove = true",
            "fields.branch",
            "fields.verification",
            "reviewer",
        ):
            self.assertIn(marker, status, marker)
        self.assertIn("functions/", commits)
        self.assertIn("self-improve-toggle", html)
        self.assertIn('id="self-improve-toggle"', html)
        self.assertIn(".self-improve-toggle", css)
        for marker in (
            "self-improve-toggle",
            "selfImproveEnabled",
            "ai_self_improve",
            "selfImprove: Boolean",
            "verification",
        ):
            self.assertIn(marker, panel, marker)
        self.assertNotIn("detectSelfImproveIntent", panel)

        shared_path = str(ROOT / "functions" / "api" / "_shared.js")
        script = """
import { pathToFileURL } from 'node:url';
const m = await import(pathToFileURL(process.argv[1]).href);
console.log(JSON.stringify({
  modeFlag: m.isSelfImproveMode('self-improve'),
  chatFlag: m.isSelfImproveMode('chat'),
  intentPositive: m.detectSelfImproveIntent('Измени систему: добавь журнал проверок'),
  intentNegative: m.detectSelfImproveIntent('Как работает агент и где лежат файлы?'),
  intentQuestion: m.detectSelfImproveIntent('Что такое Cloudflare Pages?'),
  chatPrefix: m.buildPrefix('chat', 'req-1'),
  improvePrefix: m.buildPrefix('self-improve', 'req-1'),
  editPrefix: m.buildPrefix('edit', 'req-1')
}));
"""
        data = self._node_json(script, shared_path)
        self.assertTrue(data["modeFlag"])
        self.assertFalse(data["chatFlag"])
        self.assertTrue(data["intentPositive"])
        self.assertFalse(data["intentNegative"])
        self.assertFalse(data["intentQuestion"])
        self.assertIn("ЧАТ (ТОЛЬКО ВОПРОСЫ)", data["chatPrefix"])
        self.assertIn("Не вноси никаких правок", data["chatPrefix"])
        self.assertNotIn("АВТОНОМНОЕ УЛУЧШЕНИЕ", data["chatPrefix"])
        self.assertIn("АВТОНОМНОЕ УЛУЧШЕНИЕ СИСТЕМЫ", data["improvePrefix"])
        self.assertIn("functions/", data["improvePrefix"])
        self.assertNotIn("АВТОНОМНОЕ УЛУЧШЕНИЕ", data["editPrefix"])

    def test_self_improve_runner_helpers_and_safety(self):
        lib_path = str(ROOT / "scripts" / "self-improve-lib.mjs")
        script = """
import { pathToFileURL } from 'node:url';
const m = await import(pathToFileURL(process.argv[1]).href);
const selfBranch = m.makeFeatureBranchName({ requestId: 'Req/123 abc', selfImprove: true }, 42, 2);
const taskBranch = m.makeFeatureBranchName({ requestId: 'Req/123 abc' }, 42, 1);
console.log(JSON.stringify({
  selfBranch,
  taskBranch,
  pass: m.parseReviewVerdict('details\\nVERDICT: PASS looks good'),
  fail: m.parseReviewVerdict('issues\\nVERDICT: FAIL fix tests'),
  ansiPass: m.parseReviewVerdict('\\u001b[32mВЕРДИКТ: ПРОЙДЕНО всё ок\\u001b[0m'),
  lastWins: m.parseReviewVerdict('VERDICT: FAIL first\\nVERDICT: PASS final'),
  empty: m.parseReviewVerdict('no verdict here'),
  prompt: m.buildReviewPrompt({
    taskPrompt: 'Improve tests',
    reply: { id: 'req-1', reply: 'done' },
    diffStat: 'file | 1 +',
    diff: '+test',
    log: 'abc feat',
    checks: { checks: [{ name: 'tests', ok: true }] },
    baseBranch: 'main'
  })
}));
"""
        data = self._node_json(script, lib_path)
        self.assertTrue(data["selfBranch"].startswith("openagent/self-improve-"))
        self.assertIn("-42-a2", data["selfBranch"])
        self.assertEqual(data["selfBranch"].count("/"), 1)
        self.assertTrue(data["taskBranch"].startswith("openagent/task-"))
        self.assertTrue(data["pass"]["pass"])
        self.assertFalse(data["fail"]["pass"])
        self.assertTrue(data["fail"]["parsed"])
        self.assertTrue(data["ansiPass"]["pass"])
        self.assertTrue(data["lastWins"]["pass"])
        self.assertFalse(data["empty"]["parsed"])
        self.assertFalse(data["empty"]["pass"])
        self.assertIn("ТОЛЬКО ЧТЕНИЕ", data["prompt"])
        self.assertIn("VERDICT: PASS", data["prompt"])
        self.assertIn("Improve tests", data["prompt"])

        runner = (ROOT / "scripts" / "agent-runner.mjs").read_text(encoding="utf-8")
        verifier = (ROOT / "scripts" / "verify-project.mjs").read_text(encoding="utf-8")
        for key in (
            "GITHUB_TOKEN",
            "GITHUB_PAT",
            "ADMIN_SECRET",
            "TG_BOT_TOKEN",
            "TG_CHANNEL_ID",
            "TG_TEST_CHANNEL_ID",
            "CLOUDFLARE_API_TOKEN",
        ):
            self.assertIn(f"'{key}'", runner, key)
        self.assertIn("env.PYTHONDONTWRITEBYTECODE = '1'", runner)
        self.assertIn("env: buildAgentEnv()", runner)
        self.assertGreaterEqual(runner.count("env: buildAgentEnv()"), 6)
        self.assertIn("--unset-all", runner)
        self.assertIn("http.https://github.com/.extraheader", runner)
        self.assertIn("makeFeatureBranchName(task, RUN_ID, ATTEMPT_NUM)", runner)
        self.assertIn("pushFeatureBranch", runner)
        self.assertIn("invokeWithModelFallback", runner)
        self.assertIn("buildModelCandidates", runner)
        self.assertIn("buildSyncedCatalog", runner)
        self.assertIn(
            "fallbackModels: selection.fallbackModels",
            (ROOT / "scripts" / "self-improve-lib.mjs").read_text(encoding="utf-8"),
        )
        self.assertIn("isModelUnavailableOutput", runner)
        self.assertIn("Math.max(600, Number(process.env.OPENCODE_TIMEOUT_SEC", runner)
        self.assertIn("Math.max(240, Number(process.env.REVIEW_TIMEOUT_SEC", runner)
        self.assertIn("promoteBranchToMain", runner)
        self.assertIn("appendSystemRules(prompt, 'review')", runner)
        self.assertIn("headAfter !== headBefore", runner)
        self.assertIn("for (const key of AGENT_SECRET_ENV_KEYS)", runner)
        for marker in (
            "git diff --check",
            "node --check",
            "unittest",
            "PYTHONDONTWRITEBYTECODE",
            "yaml.safe_load",
        ):
            self.assertIn(marker, verifier, marker)

    def test_docs_describe_self_improvement_permissions(self):
        agents = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        bot_readme = (ROOT / "fintech_bot" / "README.md").read_text(encoding="utf-8")
        self.assertIn("Самоулучшение и права доступа", agents)
        self.assertIn("verify-project.mjs", agents)
        self.assertIn("openagent/", agents)
        self.assertNotIn("## Ограничения облачного запуска", agents)
        self.assertIn("Самоулучшение и ветки", readme)
        self.assertIn("Изменить систему", readme)
        self.assertNotIn("## Защищённые файлы", readme)
        self.assertIn("Самоулучшение OpenAgent", bot_readme)
        self.assertIn("verify-project.mjs", bot_readme)
        self.assertNotIn("`#ai-chat` защищён", bot_readme)

    def test_planner_window_and_early_constants(self):
        self.assertEqual(planner.WINDOW_MINUTES, 360)
        self.assertEqual(planner.EARLY_MINUTES, 20)
        self.assertEqual(planner.ANTI_BURST_MINUTES, 150)


class ContinuationAndArbitraryScheduleTests(unittest.TestCase):
    def _workflow(self, name: str):
        path = ROOT / ".github" / "workflows" / name
        return yaml.safe_load(path.read_text(encoding="utf-8")), path.read_text(encoding="utf-8")

    def _node_json(self, script: str, *args: str):
        result = subprocess.run(
            ["node", "--input-type=module", "-e", script, *args],
            cwd=str(ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr or result.stdout)
        lines = [line for line in result.stdout.splitlines() if line.strip()]
        self.assertTrue(lines, result.stderr)
        return json.loads(lines[-1])

    def test_arbitrary_schedule_slot_creation_edit_and_queue(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        state = state_store.load_state(Path("/nonexistent/state.json"))
        store = panel_store.load_store(Path("/nonexistent/store.json"))

        created = control.action_create_manual(
            {
                "headline": "Опрос к произвольному времени",
                "text": "Текст опроса",
                "rubric": "poll_interactive",
                "target": "queue",
                "scheduledFor": "2026-12-21T22:30:00+00:00",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(created["status"], "queued")
        self.assertEqual(created["scheduledFor"], "2026-12-21T22:30:00+00:00")
        self.assertEqual(created["scheduled_at"], "2026-12-21T22:30:00+00:00")
        self.assertEqual(created["slotKind"], "poll")
        self.assertEqual(created["slotKey"], f"2026-12-21:{created['id']}")

        descriptor = control.custom_slot_descriptor(created, "2099-05-01T10:15:00+00:00")
        self.assertEqual(descriptor["slotKey"], f"2099-05-01:{created['id']}")
        self.assertEqual(descriptor["scheduledFor"], "2099-05-01T10:15:00+00:00")
        self.assertEqual(descriptor["scheduled_msk"], "2099-05-01T13:15:00+03:00")

        edited = control.action_edit_item(
            {"itemId": created["id"], "scheduledFor": "2026-12-21T05:00:00+00:00"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(edited["status"], "queued")
        self.assertEqual(edited["scheduledFor"], "2026-12-21T05:00:00+00:00")
        self.assertIn("2026-12-21 05:00 UTC", edited["statusReason"])

        draft = control.action_create_manual(
            {"headline": "Черновик", "text": "Текст", "visualFormat": "plain_text"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(draft["status"], "draft")
        queued = control.action_queue_item(
            {"itemId": draft["id"], "scheduledFor": "2026-12-22T07:45:00+00:00"},
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        self.assertEqual(queued["status"], "queued")
        self.assertEqual(queued["scheduledFor"], "2026-12-22T07:45:00+00:00")
        self.assertEqual(queued["slotKind"], "main")
        self.assertIn("2026-12-22 07:45 UTC", queued["statusReason"])

    def test_arbitrary_schedule_order_and_future_waiting(self):
        now = datetime.fromisoformat("2026-12-21T05:30:00+00:00")
        config = load_config()
        state = state_store.load_state(Path("/nonexistent/state.json"))
        store = panel_store.load_store(Path("/nonexistent/store.json"))

        custom = control.action_create_manual(
            {
                "headline": "Раньше слота",
                "text": "Текст",
                "visualFormat": "plain_text",
                "target": "queue",
                "scheduledFor": "2026-12-21T05:00:00+00:00",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        preset = control.action_create_manual(
            {
                "headline": "Слот плана",
                "text": "Текст",
                "visualFormat": "plain_text",
                "target": "queue",
                "slotKey": "2026-12-21:mon_morning",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]
        future = control.action_create_manual(
            {
                "headline": "Будущее время",
                "text": "Текст",
                "visualFormat": "plain_text",
                "target": "queue",
                "scheduledFor": "2027-01-01T10:00:00+00:00",
            },
            config=config,
            state=state,
            store=store,
            now=now,
        )["item"]

        due, _expired = control.due_queue_items(store, state, now)
        due_ids = [item["id"] for item in due]
        self.assertEqual(due_ids[0], custom["id"])
        self.assertIn(preset["id"], due_ids)
        self.assertNotIn(future["id"], due_ids)
        self.assertEqual(planner.find_due_queue_item(state, store, now)["id"], custom["id"])
        evaluation = planner.queue_item_evaluation(state, future, now)
        self.assertEqual(evaluation["state"], "waiting")

    def test_proposal_count_allows_more_than_ten_with_warning_and_cap(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        config = load_config()
        for requested, expected_count in ((12, 12), (30, 25)):
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                state_path = root / "state.json"
                store_path = root / "store.json"
                state_store.save_state(state_path, state_store.load_state(state_path))
                panel_store.save_store(store_path, panel_store.load_store(store_path), now)
                counter = {"n": 0}

                def fake_generate(*args, _counter=counter, **kwargs):
                    _counter["n"] += 1
                    number = _counter["n"]
                    return {
                        "should_post": True,
                        "post_html": f"<b>Пост {number}</b>",
                        "topic_fingerprint": f"Тема {number}",
                        "cover": {"headline": f"Тема {number}"},
                        "rubric": "market_fintech",
                        "source_urls": [],
                    }

                with mock.patch.object(control, "collect_candidates", return_value={}), mock.patch.object(
                    control, "generate_post_file", side_effect=fake_generate
                ):
                    result = control.run_action(
                        "generate_proposals",
                        {"count": requested, "action": "generate_proposals"},
                        config=config,
                        config_path=BOT_DIR / "config.json",
                        state_path=state_path,
                        store_path=store_path,
                        now=now,
                    )
                self.assertTrue(result["ok"])
                self.assertEqual(result["requested"], requested)
                self.assertEqual(result["maxCount"], 25)
                self.assertEqual(result["count"], expected_count)
                self.assertEqual(len(result["items"]), expected_count)
                warnings = " ".join(result.get("warnings") or [])
                self.assertIn("10", warnings)
                if requested > 25:
                    self.assertIn("25", warnings)

    def test_continuation_helpers_and_dispatch(self):
        script = r"""
process.env.GITHUB_REPOSITORY = 'org/repo';
process.env.GITHUB_TOKEN = 'test-token';
process.env.GITHUB_BRANCH = 'main';
const { pathToFileURL } = await import('node:url');
const m = await import(pathToFileURL(process.argv[1]).href);
const now = Date.parse('2026-12-21T05:30:00Z');
const failedMeta = {
  requestId: 'req1',
  prompt: 'do work',
  mode: 'edit',
  status: 'failed',
  attempts: 1,
  continuations: 0,
  lastFailedAt: '2026-12-21T05:00:00Z',
  updatedAt: '2026-12-21T05:00:00Z'
};
const decisionConfig = { maxCount: 3, maxAttempts: 12, retryDelayMs: 15 * 60000, staleMs: 60 * 60000 };
const decisions = {
  retryDelay: m.continuationDecision(
    { ...failedMeta, lastFailedAt: '2026-12-21T05:25:00Z' },
    'openagent/task-req1',
    now,
    decisionConfig
  ),
  retryReady: m.continuationDecision(failedMeta, 'openagent/task-req1', now, decisionConfig),
  stale: m.continuationDecision(
    { ...failedMeta, status: 'running', lastAttemptAt: '2026-12-21T03:00:00Z', updatedAt: '2026-12-21T03:00:00Z' },
    'openagent/self-improve-x',
    now,
    decisionConfig
  ),
  cancelled: m.continuationDecision({ ...failedMeta, status: 'cancelled' }, 'openagent/task-req1', now, decisionConfig),
  chat: m.continuationDecision({ ...failedMeta, mode: 'chat' }, 'openagent/task-req1', now, decisionConfig),
  exhausted: m.continuationDecision({ ...failedMeta, continuations: 3 }, 'openagent/task-req1', now, decisionConfig)
};
const payload = m.buildContinuationPayload(failedMeta, 'openagent/task-req1', {}, now);
const calls = [];
const json = (obj) => ({ ok: true, status: 200, json: async () => obj });
const metaBytes = Buffer.from(JSON.stringify(failedMeta)).toString('base64');
globalThis.fetch = async (url, options = {}) => {
  const u = new URL(url);
  const p = u.pathname;
  const method = options.method || 'GET';
  calls.push({ method, path: p, body: options.body ? JSON.parse(options.body) : null });
  if (p.endsWith('/branches')) {
    return json([{ name: 'openagent/task-req1' }, { name: 'openagent/old-merged' }]);
  }
  if (p.includes('/contents/.openagent/task.json')) {
    if (method === 'GET') {
      if (u.searchParams.get('ref') === 'openagent/old-merged') {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return json({ content: metaBytes, sha: 'sha1' });
    }
    if (method === 'PUT') return json({ content: { sha: 'sha2' } });
  }
  if (p.includes('/compare/')) {
    return json({ ahead_by: p.includes('old-merged') ? 0 : 1 });
  }
  if (p.includes('/git/refs/heads/openagent/old-merged') && method === 'DELETE') {
    return { ok: true, status: 204, json: async () => ({}) };
  }
  if (p.endsWith('/dispatches') && method === 'POST') {
    return { ok: true, status: 204, json: async () => ({}) };
  }
  return { ok: false, status: 500, json: async () => ({ message: `unexpected ${method} ${url}` }) };
};
const summary = await m.runContinuation({
  GITHUB_REPOSITORY: 'org/repo',
  GITHUB_TOKEN: 'test-token',
  GITHUB_BRANCH: 'main',
  CONTINUATION_RETRY_DELAY_MINUTES: '15',
  CONTINUATION_STALE_MINUTES: '60',
  CONTINUATION_MAX_PER_RUN: '3',
  CONTINUATION_MAX_COUNT: '3',
  CONTINUATION_MAX_ATTEMPTS: '12'
}, now);
console.log(JSON.stringify({ decisions, payload, summary, calls }));
"""
        # Keep argv[1] relative so importing the module does not run main().
        script_path = os.path.relpath(ROOT / "scripts" / "agent-continuation.mjs", ROOT)
        data = self._node_json(script, script_path)
        decisions = data["decisions"]
        self.assertFalse(decisions["retryDelay"]["eligible"])
        self.assertTrue(decisions["retryReady"]["eligible"])
        self.assertTrue(decisions["stale"]["eligible"])
        self.assertFalse(decisions["cancelled"]["eligible"])
        self.assertFalse(decisions["chat"]["eligible"])
        self.assertFalse(decisions["exhausted"]["eligible"])
        self.assertEqual(data["payload"]["resumeBranch"], "openagent/task-req1")
        self.assertTrue(data["payload"]["continuation"])
        self.assertEqual(data["payload"]["continuationId"], "req1-c1")

        summary = data["summary"]
        self.assertEqual(len(summary["dispatched"]), 1)
        self.assertEqual(summary["dispatched"][0]["branch"], "openagent/task-req1")
        self.assertEqual(summary["dispatched"][0]["continuations"], 1)
        self.assertIn("openagent/old-merged", summary["cleanedMerged"])

        calls = data["calls"]
        dispatch = next(call for call in calls if call["path"].endswith("/dispatches"))
        self.assertEqual(dispatch["body"]["event_type"], "opencode-edit")
        self.assertEqual(dispatch["body"]["client_payload"]["resumeBranch"], "openagent/task-req1")
        put = next(call for call in calls if call["method"] == "PUT")
        updated = json.loads(base64.b64decode(put["body"]["content"]).decode("utf-8"))
        self.assertEqual(updated["continuations"], 1)
        self.assertEqual(updated["status"], "dispatched")
        self.assertNotIn("_sha", updated)

    def test_continuation_workflow_runner_and_schedule_controls(self):
        workflow, raw = self._workflow("agent-continuation.yml")
        triggers = workflow[True]
        self.assertIn("schedule", triggers)
        self.assertIn("workflow_dispatch", triggers)
        self.assertEqual(triggers["schedule"][0]["cron"], "*/15 * * * *")
        self.assertEqual(workflow["permissions"]["contents"], "write")
        self.assertEqual(workflow["permissions"]["actions"], "write")
        job = workflow["jobs"]["continuation"]
        self.assertEqual(job["runs-on"], "ubuntu-latest")
        step = next(
            s for s in job["steps"] if s.get("name") == "Dispatch delayed task continuations"
        )
        self.assertIn("node scripts/agent-continuation.mjs", step["run"])
        for key in (
            "CONTINUATION_RETRY_DELAY_MINUTES",
            "CONTINUATION_STALE_MINUTES",
            "CONTINUATION_MAX_PER_RUN",
            "CONTINUATION_MAX_COUNT",
            "CONTINUATION_MAX_ATTEMPTS",
        ):
            self.assertIn(key, step["env"])
        self.assertNotIn("TG_BOT_TOKEN", raw)

        ai_workflow, ai_raw = self._workflow("ai-agent.yml")
        self.assertIn("resumeBranch", ai_workflow[True]["workflow_dispatch"]["inputs"])
        for marker in ("INPUT_RESUME_BRANCH", "payload.resumeBranch", "payload.continuation", "payload.continuationId"):
            self.assertIn(marker, ai_raw)

        continuation = (ROOT / "scripts" / "agent-continuation.mjs").read_text(encoding="utf-8")
        for marker in (
            ".openagent/task.json",
            "resumeBranch",
            "opencode-edit",
            "updateBranchMetadata",
            "deleteMergedBranch",
            "selectNewestByRequest",
            "no_task_metadata",
        ):
            self.assertIn(marker, continuation, marker)

        runner = (ROOT / "scripts" / "agent-runner.mjs").read_text(encoding="utf-8")
        for marker in (
            "TASK_METADATA_FILE = '.openagent/task.json'",
            "isInternalTaskFile",
            "markCancelledBranch",
            "markBranchFailedAfterPromotion",
            "deleteRemoteBranch",
            "hydrateTaskFromMetadata",
            "resumeBranch",
            "continuationCount",
        ):
            self.assertIn(marker, runner, marker)

        html = (ROOT / "index.html").read_text(encoding="utf-8")
        for marker in (
            'value="15"',
            'value="20"',
            'value="25"',
            'id="final-proposals-warning"',
            'id="composer-schedule"',
            'type="datetime-local"',
        ):
            self.assertIn(marker, html, marker)

        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        for marker in (
            "datetimeLocalToIso",
            "toLocalDateTimeInput",
            "updateProposalCountWarning",
            "reschedule_item",
            "scheduledFor",
            "composer-schedule",
        ):
            self.assertIn(marker, panel, marker)

        action = (ROOT / "functions" / "api" / "final" / "action.js").read_text(encoding="utf-8")
        for marker in ("scheduledFor", "parseIsoSafe", "makeSlotKey", "Ручной слот"):
            self.assertIn(marker, action, marker)


if __name__ == "__main__":
    unittest.main(verbosity=2)
