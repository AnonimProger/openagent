#!/usr/bin/env python3
"""Static regression tests for the mobile UI, PWA shell and chat-mode safety."""

from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent


class WebUiAndPwaTests(unittest.TestCase):
    def test_index_mobile_viewport_and_pwa_meta(self) -> None:
        html = (ROOT / "index.html").read_text(encoding="utf-8")
        viewport = re.search(r'<meta\s+name="viewport"\s+content="([^"]+)"', html)
        self.assertIsNotNone(viewport)
        content = viewport.group(1)
        self.assertIn("viewport-fit=cover", content)
        self.assertIn("interactive-widget=resizes-content", content)
        self.assertIn('rel="manifest"', html)
        self.assertIn("apple-mobile-web-app-capable", html)
        self.assertIn("apple-touch-icon", html)
        self.assertIn("mobile-picker-switch", html)
        self.assertIn('data-picker-section="agents"', html)

    def test_manifest_and_icons_are_valid(self) -> None:
        manifest_path = ROOT / "manifest.webmanifest"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(manifest["display"], "standalone")
        self.assertTrue(manifest["name"])
        self.assertTrue(manifest["short_name"])
        self.assertEqual(manifest["start_url"], "/")
        self.assertEqual(manifest["scope"], "/")
        self.assertTrue(manifest["theme_color"])
        self.assertTrue(manifest["background_color"])

        icons = manifest["icons"]
        self.assertTrue(any(i["sizes"] == "192x192" for i in icons))
        self.assertTrue(any(i["sizes"] == "512x512" and i["purpose"] == "any" for i in icons))
        self.assertTrue(any(i["sizes"] == "512x512" and i["purpose"] == "maskable" for i in icons))
        ids = {i["src"] for i in icons}
        self.assertIn("/icons/icon-192.png", ids)
        self.assertIn("/icons/icon-512.png", ids)
        self.assertIn("/icons/icon-maskable-512.png", ids)
        for icon in icons:
            path = ROOT / icon["src"].lstrip("/")
            self.assertTrue(path.is_file(), path)
            with Image.open(path) as image:
                expected = tuple(int(v) for v in icon["sizes"].split("x"))
                self.assertEqual(image.size, expected)
        with Image.open(ROOT / "icons" / "apple-touch-icon.png") as apple:
            self.assertEqual(apple.size, (180, 180))

    def test_service_worker_shell_and_registration(self) -> None:
        sw = (ROOT / "sw.js").read_text(encoding="utf-8")
        self.assertIn("addEventListener('install'", sw)
        self.assertIn("addEventListener('activate'", sw)
        self.assertIn("addEventListener('fetch'", sw)
        self.assertIn("startsWith('/api/')", sw)
        self.assertIn("'/last_reply.json'", sw)
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        self.assertIn("serviceWorker.register('/sw.js'", panel)

    def test_mobile_css_uses_visual_viewport_and_single_scroll_sheet(self) -> None:
        css = (ROOT / "assets" / "app.css").read_text(encoding="utf-8")
        self.assertIn("--agent-vv-top", css)
        self.assertIn("--agent-vh", css)
        self.assertIn("body.agent-keyboard-open .agent-foot", css)
        self.assertIn(".mobile-picker-switch", css)
        self.assertIn("data-mobile-section=\"agents\"", css)
        # The compact single-scroll sheet is shared by phones and tablets.
        self.assertRegex(css, r"(?s)\.agent-panel\s*\{[^}]*top:\s*var\(--agent-vv-top")
        self.assertIn(".agent-sheet-body .model-picker-resize-top", css)
        self.assertIn(".agent-sheet-body > * { flex: none; }", css)
        panel_source = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        self.assertIn("max-width: 900px", panel_source)

    def test_restored_background_task_does_not_switch_visible_mode(self) -> None:
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        restore = panel[panel.index("function restoreActiveTaskAfterUnlock"):]
        restore = restore[: restore.index("async function submitPrompt")]
        self.assertNotIn("applyMode(mode)", restore)
        self.assertIn("Never force the visible chat/task tab", restore)

    def test_keyboard_viewport_sync_tracks_offsets_and_baseline(self) -> None:
        panel = (ROOT / "assets" / "panel.js").read_text(encoding="utf-8")
        sync = panel[panel.index("function syncAgentViewportHeight"):]
        sync = sync[: sync.index("function renderModelBar")]
        self.assertIn("--agent-vv-top", sync)
        self.assertIn("vv.offsetTop", sync)
        self.assertIn("viewportBaselineHeight", sync)
        self.assertIn("scrollHistoryToBottom", sync)


if __name__ == "__main__":
    unittest.main()
