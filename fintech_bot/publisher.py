#!/usr/bin/env python3
"""Publish a generated FinAl post to Telegram (test or main channel) and update state safely."""

from __future__ import annotations

import argparse
import html
import json
import logging
import mimetypes
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import requests

try:
    import panel_store
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import panel_store, state_store  # type: ignore

TRACKING_PARAMS = {"fbclid", "gclid", "yclid", "ref"}
PHOTO_TEXT_LIMIT = 1000

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("fintech.publisher")


class _TelegramHTMLSanitizer(HTMLParser):
    ALLOWED = {"b": "b", "strong": "b", "i": "i", "em": "i", "code": "code", "a": "a"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: List[str] = []
        self.stack: List[str] = []
        self.suppress_depth = 0

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        tag = tag.lower()
        if tag in ("script", "style"):
            self.suppress_depth += 1
            return
        if self.suppress_depth:
            return
        mapped = self.ALLOWED.get(tag)
        if not mapped:
            return
        if mapped == "a":
            href = None
            for key, value in attrs:
                if key.lower() == "href":
                    href = value
                    break
            if href is None:
                return
            href = href.strip()
            if not re.match(r"^https?://[^\s\"'<>]+$", href, flags=re.IGNORECASE):
                return
            safe_href = html.escape(href, quote=True)
            self.parts.append(f'<a href="{safe_href}">')
            self.stack.append("a")
        else:
            self.parts.append(f"<{mapped}>")
            self.stack.append(mapped)

    def handle_startendtag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in ("script", "style"):
            if self.suppress_depth > 0:
                self.suppress_depth -= 1
            return
        if self.suppress_depth:
            return
        mapped = self.ALLOWED.get(tag)
        if not mapped or mapped not in self.stack:
            return
        while self.stack:
            top = self.stack.pop()
            self.parts.append(f"</{top}>")
            if top == mapped:
                break

    def handle_data(self, data: str) -> None:
        if self.suppress_depth:
            return
        self.parts.append(html.escape(data, quote=False))

    def handle_comment(self, data: str) -> None:
        return

    def handle_decl(self, decl: str) -> None:
        return

    def handle_pi(self, data: str) -> None:
        return

    def result(self) -> str:
        while self.stack:
            top = self.stack.pop()
            self.parts.append(f"</{top}>")
        text = "".join(self.parts).strip()
        text = re.sub(r"\n{3,}", "\n\n", text)
        return text


def sanitize_telegram_html(raw_html: str) -> str:
    parser = _TelegramHTMLSanitizer()
    parser.feed(raw_html or "")
    parser.close()
    return parser.result()


def sanitize_error_text(text: Any, token: str = "") -> str:
    result = str(text)
    if token:
        result = result.replace(token, "***")
    result = re.sub(
        r"https?://api\.telegram\.org/\S+", "https://api.telegram.org/***", result
    )
    result = re.sub(r"bot\d+:[A-Za-z0-9_\-]+", "bot***", result)
    return result[:300]


def normalize_url(url: str) -> str:
    url = (url or "").strip()
    if not url:
        return ""
    try:
        parts = urlsplit(url)
    except ValueError:
        return url
    if not parts.scheme or not parts.netloc:
        return url.rstrip("/")
    query = parse_qsl(parts.query, keep_blank_values=False)
    filtered = [
        (key, value)
        for key, value in query
        if not key.lower().startswith("utm_") and key.lower() not in TRACKING_PARAMS
    ]
    path = re.sub(r"/{2,}", "/", parts.path or "/")
    if len(path) > 1:
        path = path.rstrip("/")
    return urlunsplit(
        (parts.scheme.lower(), parts.netloc.lower(), path, urlencode(filtered), "")
    )


def atomic_write_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_name: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=str(path.parent),
            prefix=".state-",
            suffix=".tmp",
            delete=False,
            newline="\n",
        ) as tmp:
            temp_name = tmp.name
            json.dump(data, tmp, ensure_ascii=False, indent=2)
            tmp.write("\n")
            tmp.flush()
            os.fsync(tmp.fileno())
        os.replace(temp_name, path)
        temp_name = None
    finally:
        if temp_name and os.path.exists(temp_name):
            try:
                os.unlink(temp_name)
            except OSError:
                pass


def load_json_file(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, json.JSONDecodeError) as exc:
        log.warning("Cannot read %s: %s", path.name, type(exc).__name__)
        return default


def update_state(
    state_path: Path,
    config: Dict[str, Any],
    candidates: Dict[str, Any],
    post: Optional[Dict[str, Any]],
    published: bool,
    now_iso: str,
    *,
    slot: Optional[Dict[str, Any]] = None,
    status: Optional[str] = None,
    reason: str = "",
    draft_id: Optional[str] = None,
    origin: str = "auto",
    channel: str = "main",
    post_id: Optional[str] = None,
) -> Dict[str, Any]:
    state = state_store.ensure_state(state_store.load_state(state_path))

    new_tg = (candidates or {}).get("newTelegramLastIds") or {}
    tg_ids = dict(state.get("telegramLastIds") or {})
    for username, value in new_tg.items():
        try:
            new_val = int(value)
        except (TypeError, ValueError):
            continue
        old_val = 0
        try:
            old_val = int(tg_ids.get(username, 0) or 0)
        except (TypeError, ValueError):
            old_val = 0
        tg_ids[username] = max(old_val, new_val)
    state["telegramLastIds"] = tg_ids

    if published and post:
        state_store.append_published_post(
            state,
            config,
            post,
            now_iso,
            slot=slot,
            origin=origin,
            reason=reason or "Опубликовано автоматически",
            channel=channel,
            post_id=post_id,
        )
    elif slot and status:
        cover = post.get("cover") if isinstance((post or {}).get("cover"), dict) else {}
        state_store.record_slot(
            state,
            slot["slotKey"],
            status,
            reason=reason or status,
            slot=slot,
            now_iso=now_iso,
            origin=origin,
            channel=channel,
            draft_id=draft_id,
            post_id=post_id,
            headline=(post or {}).get("topic_fingerprint")
            or cover.get("headline")
            or reason,
            rubric=(post or {}).get("rubric") or slot.get("rubric"),
            visual_format=(post or {}).get("visual_format"),
            signal_score=(post or {}).get("signal_score"),
        )

    state["lastRunAt"] = now_iso
    state_store.save_state(state_path, state)
    return state


def refresh_panel_snapshot(
    store_path: Path,
    snapshot_path: Path,
    state_path: Optional[Path] = None,
    config_path: Optional[Path] = None,
) -> None:
    try:
        panel_store.build_snapshot(
            state_path or store_path.with_name("state.json"),
            store_path,
            config_path or store_path.with_name("config.json"),
            snapshot_path,
            worker_url=os.environ.get("PANEL_WORKER_URL", "").strip()
            or os.environ.get("MODERATION_WORKER_URL", "").strip(),
        )
    except Exception as exc:  # noqa: BLE001 - dashboard snapshot must not break publishing
        log.warning("Panel snapshot refresh skipped: %s", type(exc).__name__)


def telegram_call(
    token: str,
    method: str,
    data: Optional[Dict[str, Any]] = None,
    files: Optional[Dict[str, Any]] = None,
    timeout: int = 30,
) -> Tuple[bool, str]:
    url = f"https://api.telegram.org/bot{token}/{method}"
    try:
        response = requests.post(url, data=data, files=files, timeout=timeout)
    except requests.RequestException as exc:
        return False, sanitize_error_text(f"{type(exc).__name__}: {exc}", token)
    try:
        payload = response.json()
    except ValueError:
        return False, f"HTTP {response.status_code}: invalid JSON"
    if response.status_code == 200 and isinstance(payload, dict) and payload.get("ok") is True:
        return True, ""
    description = ""
    if isinstance(payload, dict):
        description = str(payload.get("description") or "")
    return False, sanitize_error_text(description or f"HTTP {response.status_code}", token)


def _mime_for(path: Path, default: str) -> str:
    return mimetypes.guess_type(str(path))[0] or default


def send_photo(
    token: str, chat_id: str, cover_path: Path, caption: str
) -> Tuple[bool, str]:
    try:
        with cover_path.open("rb") as photo:
            mime = _mime_for(cover_path, "image/png")
            return telegram_call(
                token,
                "sendPhoto",
                data={
                    "chat_id": chat_id,
                    "caption": caption,
                    "parse_mode": "HTML",
                },
                files={"photo": (cover_path.name, photo, mime)},
                timeout=40,
            )
    except OSError as exc:
        return False, sanitize_error_text(f"file error: {type(exc).__name__}", token)


def send_message(token: str, chat_id: str, text: str) -> Tuple[bool, str]:
    return telegram_call(
        token,
        "sendMessage",
        data={
            "chat_id": chat_id,
            "text": text,
            "parse_mode": "HTML",
            "disable_web_page_preview": "true",
        },
        timeout=30,
    )


def send_video(
    token: str, chat_id: str, video_path: Path, caption: str
) -> Tuple[bool, str]:
    try:
        with video_path.open("rb") as video:
            mime = _mime_for(video_path, "video/mp4")
            return telegram_call(
                token,
                "sendVideo",
                data={
                    "chat_id": chat_id,
                    "caption": caption,
                    "parse_mode": "HTML",
                    "supports_streaming": "true",
                    "width": "1200",
                    "height": "676",
                },
                files={"video": (video_path.name, video, mime)},
                timeout=90,
            )
    except OSError as exc:
        return False, sanitize_error_text(f"file error: {type(exc).__name__}", token)


def send_poll(
    token: str, chat_id: str, poll: Dict[str, Any]
) -> Tuple[bool, str]:
    """Send a native anonymous channel poll (Telegram Bot API constraints enforced)."""
    import json as _json

    raw_options = poll.get("options") or []
    options: List[str] = []
    for option in raw_options:
        if isinstance(option, dict):
            text = str(option.get("text") or "")
        else:
            text = str(option)
        text = re.sub(r"<[^>]+>", "", text).strip()
        if not text:
            continue
        options.append(text[:100])
    if len(options) < 2:
        options = ["Вариант 1", "Вариант 2"]
    options = options[:12]
    question = re.sub(r"<[^>]+>", "", str(poll.get("question") or "Ваш выбор")).strip()[:300]
    data: Dict[str, Any] = {
        "chat_id": chat_id,
        "question": question,
        "options": _json.dumps(options, ensure_ascii=False),
        "is_anonymous": "true",
        "allows_multiple_answers": "true" if poll.get("allows_multiple_answers") else "false",
    }
    if poll.get("hide_results_until_closes"):
        data["hide_results_until_closes"] = "true"
    open_period = poll.get("open_period")
    if isinstance(open_period, int) and 5 <= open_period <= 2592000:
        data["open_period"] = str(open_period)
    return telegram_call(token, "sendPoll", data=data, timeout=30)


def publish_to_telegram(
    token: str,
    chat_id: str,
    post: Dict[str, Any],
    clean_html: str,
    cover_path: Path,
    media_path: Optional[Path] = None,
    media_type: Optional[str] = None,
) -> Tuple[bool, str]:
    """Publish a post, optionally using a custom photo/video from the panel."""
    visual_format = str(post.get("visual_format") or "").strip()
    if media_path is not None and media_path.is_file() and media_type in ("image", "video"):
        plain = re.sub(r"<[^>]+>", "", clean_html).strip()
        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        headline = html.escape(str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl")[:200])
        sender = send_video if media_type == "video" else send_photo
        if len(clean_html) <= PHOTO_TEXT_LIMIT:
            ok, err = sender(token, chat_id, media_path, clean_html)
            if ok:
                return True, ""
            log.warning("Custom media upload failed: %s; falling back to text", err)
            return send_message(token, chat_id, clean_html)
        ok, err = sender(token, chat_id, media_path, f"<b>{headline}</b>\n@StonksFinAl")
        if ok:
            ok_text, err_text = send_message(token, chat_id, clean_html)
            return (True, "") if ok_text else (False, err_text)
        log.warning("Custom media upload failed: %s; falling back to text", err)
        return send_message(token, chat_id, clean_html)
    if visual_format == "plain_text":
        return send_message(token, chat_id, clean_html)
    if visual_format == "poll":
        poll = post.get("poll") if isinstance(post.get("poll"), dict) else {}
        ok, err = send_poll(token, chat_id, poll)
        if not ok:
            return False, err
        plain_len = len(re.sub(r"<[^>]+>", "", clean_html))
        if plain_len > 40:
            # optional short context message before/after the poll
            ok_text, err_text = send_message(token, chat_id, clean_html)
            if not ok_text:
                log.warning("Poll context message failed: %s", err_text)
        return True, ""
    if visual_format == "video_chart":
        mp4_path = cover_path.with_suffix(".mp4")
        plain = re.sub(r"<[^>]+>", "", clean_html).strip()
        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        headline = html.escape(str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl")[:200])
        if mp4_path.is_file():
            if len(clean_html) <= 1000:
                ok, err = send_video(token, chat_id, mp4_path, clean_html)
                if ok:
                    return True, ""
                log.warning("sendVideo failed: %s; falling back to text", err)
            else:
                ok, err = send_video(token, chat_id, mp4_path, f"<b>{headline}</b>\n@StonksFinAl")
                if ok:
                    return send_message(token, chat_id, clean_html)
                log.warning("sendVideo failed: %s; falling back to text", err)
        return send_message(token, chat_id, clean_html)

    has_cover = cover_path.is_file()
    if has_cover and len(clean_html) <= PHOTO_TEXT_LIMIT:
        ok, err = send_photo(token, chat_id, cover_path, clean_html)
        if ok:
            return True, ""
        log.warning("sendPhoto failed: %s; falling back to sendMessage", err)
        return send_message(token, chat_id, clean_html)

    if has_cover:
        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        raw_headline = str(
            cover.get("headline") or post.get("topic_fingerprint") or "FinAl"
        ).strip()
        headline = html.escape(raw_headline[:200])
        short_caption = f"<b>{headline}</b>\n@StonksFinAl"
        ok_photo, err_photo = send_photo(token, chat_id, cover_path, short_caption)
        if not ok_photo:
            log.warning("sendPhoto failed: %s; sending full text", err_photo)
        return send_message(token, chat_id, clean_html)

    return send_message(token, chat_id, clean_html)


def submit_for_moderation(
    worker_url: str,
    secret: str,
    post: Dict[str, Any],
    clean_html: str,
    cover_path: Path,
    *,
    media_path: Optional[Path] = None,
    media_type: Optional[str] = None,
    slot: Optional[Dict[str, Any]] = None,
) -> Tuple[bool, str]:
    """Send a ready draft to the Cloudflare Worker for one-click approval."""
    import base64

    payload: Dict[str, Any] = {"post": post, "clean_html": clean_html}
    if slot:
        payload["slot_key"] = slot.get("slotKey")
        payload["slot_label"] = slot.get("label") or slot.get("scheduledLabel")
    candidates = []
    if media_path is not None and media_path.is_file():
        candidates.append((media_path, media_type))
    candidates.extend([(cover_path.with_suffix(".mp4"), "video"), (cover_path, "image")])
    for path, kind in candidates:
        if not path.is_file():
            continue
        try:
            if path.stat().st_size > 45 * 1024 * 1024:
                continue
            payload["media_name"] = path.name
            payload["media_mime"] = _mime_for(
                path, "video/mp4" if kind == "video" or path.suffix == ".mp4" else "image/png"
            )
            payload["media_base64"] = base64.b64encode(path.read_bytes()).decode("ascii")
            break
        except OSError:
            continue
    try:
        response = requests.post(
            worker_url.rstrip("/") + "/draft",
            json=payload,
            headers={"Authorization": f"Bearer {secret}"},
            timeout=45,
        )
    except requests.RequestException as exc:
        return False, sanitize_error_text(f"worker network error: {type(exc).__name__}")
    if response.status_code != 200:
        return False, sanitize_error_text(f"worker HTTP {response.status_code}: {response.text[:150]}")
    try:
        body = response.json()
    except ValueError:
        return False, "worker invalid JSON"
    if not body.get("ok"):
        return False, sanitize_error_text(str(body.get("error") or "worker rejected draft"))
    log.info("Draft submitted for moderation: id=%s", body.get("id"))
    return True, str(body.get("id") or "")


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Publish FinAl post to Telegram")
    parser.add_argument(
        "--post", default=str(Path(tempfile.gettempdir()) / "fintech_post.json")
    )
    parser.add_argument(
        "--cover", default=str(Path(tempfile.gettempdir()) / "fintech_cover.png")
    )
    parser.add_argument(
        "--candidates",
        default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json"),
    )
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--panel-store", default=str(script_dir / "panel_store.json"))
    parser.add_argument(
        "--panel-output", default=str(script_dir.parent / "final_panel.json")
    )
    parser.add_argument("--media", default="", help="Optional custom photo/video path")
    parser.add_argument("--media-type", default="", choices=("", "image", "video"))
    parser.add_argument("--reason", default="", help="Human-readable publication reason")
    args = parser.parse_args()

    post_path = Path(args.post)
    cover_path = Path(args.cover)
    candidates_path = Path(args.candidates)
    state_path = Path(args.state)
    config_path = Path(args.config)
    panel_store_path = Path(args.panel_store)
    panel_output_path = Path(args.panel_output)
    media_path = Path(args.media) if args.media else None
    media_type = args.media_type or ""

    config = load_json_file(config_path, {})
    post = load_json_file(post_path, {})
    candidates = load_json_file(candidates_path, {})

    dry_run = os.environ.get("DRY_RUN", "false").strip().lower() == "true"
    target = os.environ.get("TARGET_CHANNEL", "test").strip().lower() or "test"
    if target not in ("test", "main"):
        log.error("TARGET_CHANNEL must be 'test' or 'main'")
        return 1

    slot = state_store.slot_from_env()
    origin = os.environ.get("FINAL_POST_ORIGIN", "").strip() or "auto"
    reason = args.reason or os.environ.get("FINAL_PUBLISH_REASON", "").strip()
    post_id = os.environ.get("FINAL_POST_ID", "").strip() or None
    if slot and slot.get("slotKey") and post:
        post["slotKey"] = slot["slotKey"]

    now_iso = datetime.now(timezone.utc).isoformat()

    if not post.get("should_post", False):
        skip_reason = post.get("skip_reason") or "skipped"
        print(f"skip_reason: {skip_reason}")
        has_slot = bool(slot and slot.get("slotKey"))
        legacy_skip = str(skip_reason).startswith(
            ("legacy_schedule", "no_candidates", "signal_gate")
        )
        if not dry_run and target == "main" and (has_slot or not legacy_skip):
            update_state(
                state_path,
                config,
                candidates,
                post,
                published=False,
                now_iso=now_iso,
                slot=slot,
                status="skipped" if has_slot else None,
                reason=skip_reason,
                origin=origin,
                post_id=post_id,
            )
            refresh_panel_snapshot(
                panel_store_path, panel_output_path, state_path, config_path
            )
            log.info("State updated (lastRunAt, telegramLastIds%s)", ", slot skipped" if has_slot else "")
        return 0

    clean_html = sanitize_telegram_html(str(post.get("post_html") or ""))

    if dry_run:
        print(f"modelUsed: {post.get('modelUsed')}")
        print(f"rubric: {post.get('rubric')}")
        print(f"visual_format: {post.get('visual_format') or 'kpi_card'}")
        print(f"verifier_passed: {post.get('verifier_passed')}")
        print(f"post_html length: {len(clean_html)}")
        print(f"cover exists: {cover_path.is_file()}")
        if media_path:
            print(f"custom media: {media_type} {media_path.name} ({media_path.is_file()})")
        print("---")
        print(clean_html)
        return 0

    # Optional one-click moderation via Cloudflare Worker (FinAlTesting -> FinAl).
    moderation_enabled = os.environ.get("MODERATION_ENABLED", "false").strip().lower() == "true"
    worker_url = os.environ.get("MODERATION_WORKER_URL", "").strip()
    moderation_secret = os.environ.get("MODERATION_SECRET", "").strip()
    if moderation_enabled and worker_url and target == "main":
        if not moderation_secret:
            log.error("MODERATION_SECRET is required when MODERATION_WORKER_URL is set")
            return 1
        ok, result = submit_for_moderation(
            worker_url,
            moderation_secret,
            post,
            clean_html,
            cover_path,
            media_path=media_path,
            media_type=media_type or None,
            slot=slot,
        )
        if not ok:
            log.error("Moderation submission failed: %s", result)
            return 1
        draft_id = result
        update_state(
            state_path,
            config,
            candidates,
            post,
            published=False,
            now_iso=now_iso,
            slot=slot,
            status="moderation_pending",
            reason="Отправлено на премодерацию в FinAlTesting",
            draft_id=draft_id,
            origin=origin,
            post_id=post_id,
        )
        try:
            panel_store.register_moderation_item(
                panel_store_path,
                post,
                clean_html,
                draft_id,
                slot=slot,
                origin=origin,
                snapshot_path=panel_output_path,
                state_path=state_path,
                config_path=config_path,
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("Panel item registration skipped: %s", type(exc).__name__)
            refresh_panel_snapshot(
                panel_store_path, panel_output_path, state_path, config_path
            )
        log.info("Submitted to moderation worker, awaiting approval (id=%s)", draft_id)
        return 0

    token = os.environ.get("TG_BOT_TOKEN", "")
    if not token:
        log.error("TG_BOT_TOKEN is not set")
        return 1

    if target == "test":
        chat_id = os.environ.get("TG_TEST_CHANNEL_ID", "").strip()
        if not chat_id:
            log.error("TG_TEST_CHANNEL_ID is required for TARGET_CHANNEL=test")
            return 1
        full_html = "<b>[TEST]</b>\n" + clean_html
    else:
        chat_id = (
            os.environ.get("TG_CHANNEL_ID", "").strip() or "@StonksFinAl"
        )
        full_html = clean_html

    ok, error = publish_to_telegram(
        token,
        chat_id,
        post,
        full_html,
        cover_path,
        media_path=media_path,
        media_type=media_type or None,
    )
    if not ok:
        log.error("Telegram publish failed: %s", error)
        return 1

    if target == "main":
        publish_reason = reason or (
            "Опубликовано из очереди панели"
            if origin == "panel_queue"
            else "Опубликовано вручную из панели"
            if origin == "panel_manual"
            else "Опубликовано автоматически по расписанию"
        )
        update_state(
            state_path,
            config,
            candidates,
            post,
            published=True,
            now_iso=now_iso,
            slot=slot,
            reason=publish_reason,
            origin=origin,
            channel="main",
            post_id=post_id,
        )
        refresh_panel_snapshot(
            panel_store_path, panel_output_path, state_path, config_path
        )
        log.info("Published to main channel and state updated")
    else:
        log.info("Published to test channel (state not changed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
