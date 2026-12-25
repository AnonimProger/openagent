#!/usr/bin/env python3
"""Offline tests for the FinAl control panel backend and workflow wiring."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path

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
    def test_snapshot_contains_schedule_and_relevance(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            store_path = Path(tmp) / "store.json"
            snap_path = Path(tmp) / "snap.json"
            store = panel_store.load_store(store_path)
            item = control.action_create_manual(
                {
                    "headline": "Тестовая новость",
                    "text": "Первая строка\n\nВторая строка",
                    "rubric": "market_fintech",
                    "visualFormat": "plain_text",
                },
                config=load_config(),
                config_path=BOT_DIR / "config.json",
                state_path=state_path,
                store_path=store_path,
                snapshot_path=snap_path,
                media_dir=Path(tmp) / "media",
                now=datetime.fromisoformat("2026-12-21T04:50:00+00:00"),
            )["item"]
            self.assertEqual(item["status"], "proposed")
            self.assertEqual(item["post"]["rubric"], "market_fintech")
            self.assertIn("Первая строка", item["post"]["post_html"])
            snap = json.loads(snap_path.read_text(encoding="utf-8"))
            self.assertTrue(snap["items"])
            self.assertTrue(snap["schedule"])
            self.assertIn("relevance", snap["items"][0])
            self.assertTrue(any(slot["slot_key"].endswith("mon_morning") for slot in snap["schedule"]))
            self.assertIn("stats", snap)


class ControlActionTests(unittest.TestCase):
    def _ctx(self, tmp: str):
        root = Path(tmp)
        return dict(
            config=load_config(),
            config_path=BOT_DIR / "config.json",
            state_path=root / "state.json",
            store_path=root / "store.json",
            snapshot_path=root / "snap.json",
            media_dir=root / "media",
        )

    def test_manual_queue_edit_unqueue_skip_remove(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        with tempfile.TemporaryDirectory() as tmp:
            ctx = self._ctx(tmp)
            created = control.action_create_manual(
                {
                    "headline": "Заголовок",
                    "text": "Текст",
                    "rubric": "market_fintech",
                    "visualFormat": "plain_text",
                },
                now=now,
                **ctx,
            )
            item_id = created["item"]["id"]
            edited = control.action_edit_item(
                {"itemId": item_id, "headline": "Новый заголовок", "text": "Новый текст"},
                now=now,
                **ctx,
            )
            self.assertEqual(edited["item"]["headline"], "Новый заголовок")
            self.assertIn("Новый текст", edited["item"]["post"]["post_html"])

            queued = control.action_queue_item({"itemId": item_id}, now=now, **ctx)
            self.assertEqual(queued["item"]["status"], "queued")
            self.assertEqual(queued["item"]["slotKey"], "2026-12-21:mon_morning")

            unqueued = control.action_unqueue_item({"itemId": item_id}, now=now, **ctx)
            self.assertEqual(unqueued["item"]["status"], "proposed")
            self.assertNotIn("slotKey", unqueued["item"])

            queued = control.action_queue_item({"itemId": item_id}, now=now, **ctx)
            skipped = control.action_skip_item(
                {"itemId": item_id, "reason": "Не подходит"}, now=now, **ctx
            )
            self.assertEqual(skipped["item"]["status"], "skipped")
            state = state_store.load_state(ctx["state_path"])
            self.assertEqual(state["slots"]["2026-12-21:mon_morning"]["status"], "skipped")
            removed = control.action_remove_item({"itemId": item_id}, now=now, **ctx)
            self.assertTrue(removed["ok"])

    def test_manual_queue_with_explicit_slot_and_conflict(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        with tempfile.TemporaryDirectory() as tmp:
            ctx = self._ctx(tmp)
            first = control.action_create_manual(
                {"headline": "A", "text": "A", "target": "queue", "slotKey": "2026-12-21:mon_morning"},
                now=now,
                **ctx,
            )["item"]
            self.assertEqual(first["status"], "queued")
            second = control.action_create_manual(
                {"headline": "B", "text": "B"}, now=now, **ctx
            )["item"]
            with self.assertRaises(control.ControlError):
                control.action_queue_item(
                    {"itemId": second["id"], "slotKey": "2026-12-21:mon_morning"},
                    now=now,
                    **ctx,
                )

    def test_tick_expires_stale_queue_item(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        with tempfile.TemporaryDirectory() as tmp:
            ctx = self._ctx(tmp)
            created = control.action_create_manual(
                {"headline": "A", "text": "A", "target": "queue", "slotKey": "2026-12-21:mon_morning"},
                now=now,
                **ctx,
            )["item"]
            late = datetime.fromisoformat("2026-12-21T12:00:00+00:00")
            result = control.action_tick(now=late, **ctx)
            self.assertEqual(result["expired"], [created["id"]])
            store = panel_store.load_store(ctx["store_path"])
            item = panel_store.find_item(store, created["id"])
            self.assertEqual(item["status"], "skipped")
            self.assertIn("истёк", item["statusReason"])

    def test_preflight_flags_llm_and_media(self):
        now = datetime.fromisoformat("2026-12-21T04:50:00+00:00")
        with tempfile.TemporaryDirectory() as tmp:
            ctx = self._ctx(tmp)
            store = panel_store.load_store(ctx["store_path"])
            store["items"] = [
                panel_store.normalize_item(
                    {
                        "id": "due-1",
                        "status": "queued",
                        "origin": "manual",
                        "headline": "Due",
                        "slotKey": "test:due",
                        "scheduledFor": state_store.utc_now_iso(),
                    }
                )
            ]
            panel_store.save_store(ctx["store_path"], store)
            args = type(
                "Args",
                (),
                {
                    "state": str(ctx["state_path"]),
                    "store": str(ctx["store_path"]),
                    "config": str(ctx["config_path"]),
                    "snapshot": str(ctx["snapshot_path"]),
                    "media_dir": str(ctx["media_dir"]),
                },
            )()
            tick = control.preflight("final_panel_tick", {}, "", args)
            self.assertTrue(tick["should_run"])
            self.assertTrue(tick["needs_media"])
            self.assertFalse(tick["needs_llm"])
            llm = control.preflight(
                "final_panel_action",
                {"action": "ai_edit", "payload": {"itemId": "x"}},
                "ai_edit",
                args,
            )
            self.assertTrue(llm["needs_llm"])
            pub = control.preflight(
                "final_panel_action",
                {"action": "publish_item", "payload": {"itemId": "x"}},
                "publish_item",
                args,
            )
            self.assertTrue(pub["needs_media"])
            callback = control.preflight("final_published", {}, "", args)
            self.assertTrue(callback["should_run"])
            self.assertFalse(callback["needs_llm"])


class WorkflowAndPanelTests(unittest.TestCase):
    def test_control_workflow_yaml(self):
        path = ROOT / ".github" / "workflows" / "final-control.yml"
        workflow = yaml.safe_load(path.read_text(encoding="utf-8"))
        self.assertEqual(workflow["concurrency"]["group"], "final-fintech-autopost")
        crons = [item["cron"] for item in workflow[True]["schedule"]]
        self.assertEqual(crons, ["*/15 * * * *"])
        types = workflow[True]["repository_dispatch"]["types"]
        for event_type in (
            "final_panel_action",
            "final_published",
            "final_skipped",
            "final_regenerate",
            "final_panel_tick",
        ):
            self.assertIn(event_type, types)
        steps = workflow["jobs"]["control"]["steps"]
        preflight = next(s for s in steps if s.get("name") == "Preflight")
        self.assertIn("--preflight", preflight["run"])
        apply_step = next(s for s in steps if s.get("name") == "Apply panel action")
        self.assertIn("PANEL_WORKER_URL", apply_step["env"])
        commit = next(s for s in steps if s.get("name") == "Commit panel state")
        self.assertIn("final_panel.json", commit["run"])
        self.assertIn("fintech_bot/panel_store.json", commit["run"])

    def test_panel_embedded_outside_protected_chat(self):
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="final-panel"', html)
        self.assertIn("final_panel.json?t=", html)
        self.assertIn("/panel/action", html)
        self.assertIn("/panel/media", html)
        chat_pos = html.index('id="ai-chat"')
        panel_pos = html.index('id="final-panel"')
        self.assertLess(panel_pos, chat_pos)
        self.assertNotIn("#final-panel", html[html.index('id="ai-chat"') : chat_pos + 2000])

    def test_worker_panel_endpoints_and_dispatch(self):
        worker = (
            ROOT / "cloudflare" / "final_moderation_worker" / "src" / "index.js"
        ).read_text(encoding="utf-8")
        for marker in (
            '"/panel/state"',
            '"/panel/action"',
            '"/panel/media"',
            "final_auto_slot",
            "final_panel_tick",
            "access-control-allow-origin",
            "PANEL_SECRET",
            "slot_key: body.slot_key",
        ):
            self.assertIn(marker, worker)
        wrangler = (
            ROOT / "cloudflare" / "final_moderation_worker" / "wrangler.toml"
        ).read_text(encoding="utf-8")
        self.assertIn("GITHUB_REPO", wrangler)
        self.assertIn("PANEL_SECRET", wrangler)

    def test_planner_window_constant(self):
        self.assertEqual(planner.WINDOW_MINUTES, 180)


if __name__ == "__main__":
    unittest.main(verbosity=2)
