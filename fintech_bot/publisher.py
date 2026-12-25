#!/usr/bin/env python3
"""Publish a generated FinAl post to Telegram (test or main channel) and update state safely."""

from __future__ import annotations

import argparse
import base64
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
    import publish_gate
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import publish_gate, state_store  # type: ignore

TRACKING_PARAMS = {"fbclid", "gclid", "yclid", "ref"}
PHOTO_TEXT_LIMIT = 1000
CAPTION_LIMIT = 1024
TEXT_LIMIT = 4096
VIDEO_WIDTH = 1280
VIDEO_HEIGHT = 720

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("fintech.publisher")


class _TelegramHTMLSanitizer(HTMLParser):
    ALLOWED = {
        "b": "b",
        "strong": "b",
        "i": "i",
        "em": "i",
        "u": "u",
        "s": "s",
        "strike": "s",
        "del": "s",
        "code": "code",
        "pre": "pre",
        "blockquote": "blockquote",
        "a": "a",
    }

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
    state_store.atomic_write_json(path, data)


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
            post_id=post_id,
            headline=(post or {}).get("topic_fingerprint")
            or cover.get("headline")
            or reason,
            rubric=(post or {}).get("rubric") or slot.get("rubric"),
            visual_format=(post or {}).get("visual_format"),
            signal_score=(post or {}).get("signal_score"),
        )

    state["lastRunAt"] = now_iso
    slot_key = str((slot or {}).get("slotKey") or "")
    if published:
        published_id = ""
        if post_id:
            published_id = post_id
        elif state.get("publishedPosts"):
            last = state["publishedPosts"][-1]
            if isinstance(last, dict):
                published_id = str(last.get("id") or "")
        state_store.record_diagnostic(
            state,
            "last_publish",
            {
                "ok": True,
                "status": "published",
                "reason": reason,
                "origin": origin,
                "channel": channel,
                "slotKey": slot_key,
                "postId": published_id,
            },
            now_iso=now_iso,
            counter="published",
        )
    else:
        state_store.record_diagnostic(
            state,
            "last_skip",
            {
                "ok": False,
                "status": status or "skipped",
                "reason": reason,
                "origin": origin,
                "channel": channel,
                "slotKey": slot_key,
                "postId": post_id,
            },
            now_iso=now_iso,
            counter="skipped",
        )
    state_store.save_state(state_path, state)
    return state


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


def probe_video_meta(video_path: Path) -> Tuple[int, int, int]:
    """Return (width, height, duration_seconds) using ffprobe when available."""
    import shutil
    import subprocess

    ffprobe = shutil.which("ffprobe")
    duration = 0
    width = VIDEO_WIDTH
    height = VIDEO_HEIGHT
    if ffprobe:
        try:
            out = subprocess.run(
                [
                    ffprobe,
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height:format=duration",
                    "-of",
                    "csv=p=0",
                    str(video_path),
                ],
                capture_output=True,
                text=True,
                timeout=15,
            )
            lines = [line.strip() for line in (out.stdout or "").splitlines() if line.strip()]
            if lines:
                parts = lines[0].split(",")
                if len(parts) >= 2:
                    width = int(float(parts[0])) or width
                    height = int(float(parts[1])) or height
                if len(lines) > 1:
                    duration = int(round(float(lines[1])))
        except Exception:  # noqa: BLE001 - metadata is best-effort
            pass
    if not duration:
        try:
            env_duration = int(os.environ.get("FINAL_VIDEO_DURATION", "0") or 0)
        except ValueError:
            env_duration = 0
        duration = env_duration or 5
    return width, height, duration


def github_api_base() -> Tuple[str, Dict[str, str]]:
    token = (
        os.environ.get("GITHUB_TOKEN")
        or os.environ.get("GH_TOKEN")
        or os.environ.get("GITHUB_PAT")
        or ""
    ).strip()
    repo_full = (os.environ.get("GITHUB_REPOSITORY") or "AnonimProger/openagent").strip()
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    return f"https://api.github.com/repos/{repo_full}", headers


def fetch_asset_bytes(asset_id: str) -> Optional[bytes]:
    """Download a private draft-release asset via GitHub Releases API."""
    asset_id = str(asset_id or "").strip()
    if not asset_id:
        return None
    base, headers = github_api_base()
    if not os.environ.get("GITHUB_TOKEN") and not os.environ.get("GH_TOKEN") and not os.environ.get("GITHUB_PAT"):
        return None
    url = f"{base}/releases/assets/{asset_id}"
    try:
        response = requests.get(
            url,
            headers={**headers, "Accept": "application/octet-stream"},
            timeout=90,
            allow_redirects=True,
        )
    except requests.RequestException:
        return None
    if response.status_code != 200:
        return None
    content_type = (response.headers.get("Content-Type") or "").lower()
    if "application/json" in content_type:
        try:
            payload = response.json()
            if payload.get("encoding") == "base64" and payload.get("content"):
                return base64.b64decode(payload["content"])
        except Exception:  # noqa: BLE001
            return None
    return response.content


def materialize_asset(asset_id: str, mime: str = "") -> Optional[Path]:
    """Download an asset_id into a temporary file for Telegram upload."""
    data = fetch_asset_bytes(asset_id)
    if not data:
        return None
    suffix = ".mp4" if str(mime or "").startswith("video/") else ".png"
    if "jpeg" in str(mime or ""):
        suffix = ".jpg"
    elif "webp" in str(mime or ""):
        suffix = ".webp"
    handle = tempfile.NamedTemporaryFile(prefix="final-asset-", suffix=suffix, delete=False)
    try:
        handle.write(data)
        handle.close()
    except OSError:
        try:
            handle.close()
        except OSError:
            pass
        return None
    return Path(handle.name)


def send_video(
    token: str,
    chat_id: str,
    video_path: Path,
    caption: str,
    *,
    duration: Optional[int] = None,
    width: Optional[int] = None,
    height: Optional[int] = None,
    cover_path: Optional[Path] = None,
) -> Tuple[bool, str]:
    try:
        probed_w, probed_h, probed_duration = probe_video_meta(video_path)
        with video_path.open("rb") as video:
            mime = _mime_for(video_path, "video/mp4")
            files: Dict[str, Any] = {"video": (video_path.name, video, mime)}
            cover_file = None
            if cover_path is not None and cover_path.is_file():
                cover_file = cover_path.open("rb")
                files["cover"] = (
                    cover_path.name,
                    cover_file,
                    _mime_for(cover_path, "image/jpeg"),
                )
            try:
                return telegram_call(
                    token,
                    "sendVideo",
                    data={
                        "chat_id": chat_id,
                        "caption": caption,
                        "parse_mode": "HTML",
                        "supports_streaming": "true",
                        "width": str(int(width or probed_w or VIDEO_WIDTH)),
                        "height": str(int(height or probed_h or VIDEO_HEIGHT)),
                        "duration": str(int(duration or probed_duration or 5)),
                    },
                    files=files,
                    timeout=120,
                )
            finally:
                if cover_file is not None:
                    cover_file.close()
    except OSError as exc:
        return False, sanitize_error_text(f"file error: {type(exc).__name__}", token)


def send_poll(token: str, chat_id: str, poll: Dict[str, Any]) -> Tuple[bool, str]:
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
        "options": json.dumps(options, ensure_ascii=False),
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
            if len(clean_html) <= PHOTO_TEXT_LIMIT:
                ok, err = send_video(
                    token,
                    chat_id,
                    mp4_path,
                    clean_html,
                    cover_path=cover_path if cover_path.is_file() else None,
                )
                if ok:
                    return True, ""
                log.warning("sendVideo failed: %s; falling back to text", err)
            else:
                ok, err = send_video(
                    token,
                    chat_id,
                    mp4_path,
                    f"<b>{headline}</b>\n@StonksFinAl",
                    cover_path=cover_path if cover_path.is_file() else None,
                )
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


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Publish FinAl post to Telegram")
    parser.add_argument("--post", default=str(Path(tempfile.gettempdir()) / "fintech_post.json"))
    parser.add_argument("--cover", default=str(Path(tempfile.gettempdir()) / "fintech_cover.png"))
    parser.add_argument("--candidates", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json"))
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--panel-store", default=str(script_dir / "panel_store.json"))
    parser.add_argument("--media", default="", help="Optional custom photo/video path")
    parser.add_argument("--media-type", default="", choices=("", "image", "video"))
    parser.add_argument("--asset-id", default="", help="Private draft-release media asset_id")
    parser.add_argument("--reason", default="", help="Human-readable publication reason")
    args = parser.parse_args()

    post_path = Path(args.post)
    cover_path = Path(args.cover)
    candidates_path = Path(args.candidates)
    state_path = Path(args.state)
    config_path = Path(args.config)
    media_path = Path(args.media) if args.media else None
    media_type = args.media_type or ""
    temp_asset_path: Optional[Path] = None

    config = load_json_file(config_path, {})
    post = load_json_file(post_path, {})
    candidates = load_json_file(candidates_path, {})

    if args.asset_id:
        asset_media = post.get("media") if isinstance(post.get("media"), dict) else {}
        temp_asset_path = materialize_asset(
            args.asset_id,
            str(asset_media.get("mime") or ""),
        )
        if temp_asset_path:
            media_path = temp_asset_path
            media_type = (
                "video"
                if str(asset_media.get("type") or "") == "video"
                or str(asset_media.get("mime") or "").startswith("video/")
                or temp_asset_path.suffix == ".mp4"
                else "image"
            )
        else:
            log.warning("Could not download media asset %s; publishing without custom media", args.asset_id)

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
            log.info("State updated (lastRunAt, telegramLastIds%s)", ", slot skipped" if has_slot else "")
        return 0

    gate = publish_gate.evaluate(post, config if isinstance(config, dict) else {})
    if not dry_run:
        if target == "main":
            state = state_store.load_state(state_path)
            slot_key = str((slot or {}).get("slotKey") or post.get("slotKey") or "")
            duplicate_reason = ""
            if post_id and state_store.is_post_published(state, post_id):
                duplicate_reason = f"post_already_published:{post_id}"
            elif slot_key and state_store.is_slot_published(state, slot_key):
                duplicate_reason = f"slot_already_published:{slot_key}"
            if duplicate_reason:
                print(f"skip_reason: {duplicate_reason}")
                log.info("Idempotency guard skipped publish: %s", duplicate_reason)
                return 0
        if not gate.get("ok"):
            details = " | ".join(
                f"{entry.get('code')}: {entry.get('message')}"
                for entry in (gate.get("errors") or [])[:4]
                if isinstance(entry, dict)
            )
            skip_reason = (str(gate.get("reason") or "quality_gate") + (" — " + details if details else ""))[:500]
            print(f"skip_reason: {skip_reason}")
            log.warning("Quality gate blocked publish: %s", skip_reason)
            if target == "main":
                has_slot = bool(slot and slot.get("slotKey"))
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
            return 0
        for entry in gate.get("errors") or []:
            if isinstance(entry, dict):
                log.warning(
                    "Quality gate fail-open (%s): %s",
                    entry.get("code"),
                    entry.get("message"),
                )

    clean_html = sanitize_telegram_html(str(post.get("post_html") or ""))

    if dry_run:
        print(f"modelUsed: {post.get('modelUsed')}")
        print(f"rubric: {post.get('rubric')}")
        print(f"visual_format: {post.get('visual_format') or 'kpi_card'}")
        print(f"verifier_passed: {post.get('verifier_passed')}")
        print(f"quality_gate: {'blocked: ' + str(gate.get('reason') or 'quality_gate') if not gate.get('ok') else 'ok'}")
        print(f"post_html length: {len(clean_html)}")
        print(f"cover exists: {cover_path.is_file()}")
        if media_path:
            print(f"custom media: {media_type} {media_path.name} ({media_path.is_file()})")
        print("---")
        print(clean_html)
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
        chat_id = os.environ.get("TG_CHANNEL_ID", "").strip() or "@StonksFinAl"
        full_html = clean_html

    try:
        ok, error = publish_to_telegram(
            token,
            chat_id,
            post,
            full_html,
            cover_path,
            media_path=media_path,
            media_type=media_type or None,
        )
    finally:
        if temp_asset_path is not None:
            try:
                temp_asset_path.unlink(missing_ok=True)
            except OSError:
                pass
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
        log.info("Published to main channel and state updated")
    else:
        log.info("Published to test channel (state not changed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
