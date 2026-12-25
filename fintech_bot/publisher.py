#!/usr/bin/env python3
"""Publish a generated FinAl post to Telegram (test or main channel) and update state safely."""

from __future__ import annotations

import argparse
import html
import json
import logging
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
) -> None:
    default_state = {
        "seenUrls": [],
        "telegramLastIds": {},
        "publishedPosts": [],
        "lastRunAt": None,
        "lastPublishedAt": None,
    }
    state = load_json_file(state_path, default_state)
    if not isinstance(state, dict):
        state = default_state
    for key, value in default_state.items():
        state.setdefault(key, value)

    dedup = config.get("dedup") or {}
    max_urls = int(dedup.get("maxStoredUrls", 400))
    max_topics = int(dedup.get("maxStoredTopics", 40))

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
        source_urls = post.get("source_urls") or []
        if not isinstance(source_urls, list):
            source_urls = []
        seen = list(state.get("seenUrls") or [])
        seen_set = set(seen)
        normalized_urls: List[str] = []
        for url in source_urls:
            if not isinstance(url, str) or not url.strip():
                continue
            normalized = normalize_url(url)
            if normalized and normalized not in normalized_urls:
                normalized_urls.append(normalized)
            if normalized and normalized not in seen_set:
                seen.append(normalized)
                seen_set.add(normalized)
        state["seenUrls"] = seen[-max_urls:] if max_urls > 0 else []

        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        headline = cover.get("headline") or post.get("topic_fingerprint") or ""
        posts = list(state.get("publishedPosts") or [])
        posts.append(
            {
                "date": now_iso,
                "rubric": post.get("rubric"),
                "topic_fingerprint": post.get("topic_fingerprint"),
                "headline": headline,
                "urls": normalized_urls,
                "modelUsed": post.get("modelUsed"),
                "visualFormat": post.get("visual_format") or "kpi_card",
                "signalScore": post.get("signal_score"),
            }
        )
        state["publishedPosts"] = posts[-max_topics:] if max_topics > 0 else []
        state["lastPublishedAt"] = now_iso

    state["lastRunAt"] = now_iso
    atomic_write_json(state_path, state)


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


def send_photo(
    token: str, chat_id: str, cover_path: Path, caption: str
) -> Tuple[bool, str]:
    try:
        with cover_path.open("rb") as photo:
            return telegram_call(
                token,
                "sendPhoto",
                data={
                    "chat_id": chat_id,
                    "caption": caption,
                    "parse_mode": "HTML",
                },
                files={"photo": (cover_path.name, photo, "image/png")},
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
                files={"video": (video_path.name, video, "video/mp4")},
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
) -> Tuple[bool, str]:
    visual_format = str(post.get("visual_format") or "").strip()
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
) -> Tuple[bool, str]:
    """Send a ready draft to the Cloudflare Worker for one-click approval."""
    import base64

    payload: Dict[str, Any] = {"post": post, "clean_html": clean_html}
    for path in (cover_path, cover_path.with_suffix(".mp4")):
        if path.is_file():
            try:
                if path.stat().st_size > 45 * 1024 * 1024:
                    continue
                payload["media_name"] = path.name
                payload["media_mime"] = "video/mp4" if path.suffix == ".mp4" else "image/png"
                payload["media_base64"] = base64.b64encode(path.read_bytes()).decode("ascii")
                if path.suffix == ".mp4":
                    payload["media_name"] = path.name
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
    args = parser.parse_args()

    post_path = Path(args.post)
    cover_path = Path(args.cover)
    candidates_path = Path(args.candidates)
    state_path = Path(args.state)
    config_path = Path(args.config)

    config = load_json_file(config_path, {})
    post = load_json_file(post_path, {})
    candidates = load_json_file(candidates_path, {})

    dry_run = os.environ.get("DRY_RUN", "false").strip().lower() == "true"
    target = os.environ.get("TARGET_CHANNEL", "test").strip().lower() or "test"
    if target not in ("test", "main"):
        log.error("TARGET_CHANNEL must be 'test' or 'main'")
        return 1

    now_iso = datetime.now(timezone.utc).isoformat()

    if not post.get("should_post", False):
        skip_reason = post.get("skip_reason") or "skipped"
        print(f"skip_reason: {skip_reason}")
        if (
            not dry_run
            and target == "main"
            and not str(skip_reason).startswith(("legacy_schedule", "no_candidates", "signal_gate"))
        ):
            update_state(
                state_path, config, candidates, post, published=False, now_iso=now_iso
            )
            log.info("State updated (lastRunAt, telegramLastIds)")
        return 0

    clean_html = sanitize_telegram_html(str(post.get("post_html") or ""))

    if dry_run:
        print(f"modelUsed: {post.get('modelUsed')}")
        print(f"rubric: {post.get('rubric')}")
        print(f"visual_format: {post.get('visual_format') or 'kpi_card'}")
        print(f"verifier_passed: {post.get('verifier_passed')}")
        print(f"post_html length: {len(clean_html)}")
        print(f"cover exists: {cover_path.is_file()}")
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
            worker_url, moderation_secret, post, clean_html, cover_path
        )
        if not ok:
            log.error("Moderation submission failed: %s", result)
            return 1
        log.info("Submitted to moderation worker, awaiting approval (id=%s)", result)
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

    ok, error = publish_to_telegram(token, chat_id, post, full_html, cover_path)
    if not ok:
        log.error("Telegram publish failed: %s", error)
        return 1

    if target == "main":
        update_state(
            state_path, config, candidates, post, published=True, now_iso=now_iso
        )
        log.info("Published to main channel and state updated")
    else:
        log.info("Published to test channel (state not changed)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
