#!/usr/bin/env python3
"""Shared state helpers for the FinAl channel and the management panel.

The module keeps `fintech_bot/state.json` backwards compatible while adding:
  * `slots` — per-slot statuses (published / moderation / skipped / cancelled)
  * extended metadata on `publishedPosts` used by the dashboard
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

TRACKING_PARAMS = {"fbclid", "gclid", "yclid", "ref"}

# Slot statuses that must never be generated/published again by the scheduler.
HANDLED_STATUSES = {
    "published",
    "moderation_pending",
    "submitted",
    "skipped",
    "cancelled",
    "failed_permanent",
}

DEFAULT_STATE: Dict[str, Any] = {
    "seenUrls": [],
    "telegramLastIds": {},
    "publishedPosts": [],
    "lastRunAt": None,
    "lastPublishedAt": None,
    "slots": {},
}


def utc_now_iso(now: Optional[datetime] = None) -> str:
    value = now or datetime.now(timezone.utc)
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat()


def normalize_url(url: str) -> str:
    """Drop tracking params and normalize host/path without breaking tests."""
    value = (url or "").strip()
    if not value:
        return ""
    try:
        parts = urlsplit(value)
    except ValueError:
        return value
    if not parts.scheme or not parts.netloc:
        return value.rstrip("/")
    query = parse_qsl(parts.query, keep_blank_values=False)
    filtered = [
        (key, val)
        for key, val in query
        if not key.lower().startswith("utm_") and key.lower() not in TRACKING_PARAMS
    ]
    path = (parts.path or "/").replace("//", "/")
    if len(path) > 1:
        path = path.rstrip("/")
    return urlunsplit(
        (parts.scheme.lower(), parts.netloc.lower(), path, urlencode(filtered), "")
    )


def ensure_state(state: Any) -> Dict[str, Any]:
    if not isinstance(state, dict):
        state = {}
    for key, value in DEFAULT_STATE.items():
        if key not in state or (isinstance(value, (list, dict)) and not isinstance(state.get(key), type(value))):
            state[key] = json.loads(json.dumps(value))
    if not isinstance(state.get("slots"), dict):
        state["slots"] = {}
    return state


def load_state(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return ensure_state({})
    try:
        with path.open("r", encoding="utf-8") as fh:
            return ensure_state(json.load(fh))
    except (OSError, json.JSONDecodeError):
        return ensure_state({})


def atomic_write_json(path: Path, data: Any) -> None:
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
        Path(temp_name).replace(path)
    finally:
        if temp_name:
            try:
                Path(temp_name).unlink(missing_ok=True)
            except OSError:
                pass


def save_state(path: Path, state: Dict[str, Any]) -> None:
    atomic_write_json(path, ensure_state(state))


def sanitize_diagnostic_text(value: Any, limit: int = 300) -> str:
    """Keep persisted diagnostics readable and free of bot tokens."""
    text = re.sub(r"bot\d+:[A-Za-z0-9_\-]+", "bot***", str(value or ""))
    text = re.sub(r"https?://api\.telegram\.org/\S+", "https://api.telegram.org/***", text)
    return text[: max(1, int(limit))]


def scrub_diagnostic_value(value: Any, depth: int = 0) -> Any:
    return _scrub_diagnostic_value(value, depth)


def _scrub_diagnostic_value(value: Any, depth: int = 0) -> Any:
    if depth > 3:
        return sanitize_diagnostic_text(value)
    if isinstance(value, str):
        return sanitize_diagnostic_text(value)
    if isinstance(value, list):
        return [_scrub_diagnostic_value(item, depth + 1) for item in value[:20]]
    if isinstance(value, dict):
        return {
            sanitize_diagnostic_text(key, 60): _scrub_diagnostic_value(item, depth + 1)
            for key, item in list(value.items())[:30]
        }
    return value


def record_diagnostic(
    state: Dict[str, Any],
    key: str,
    payload: Optional[Dict[str, Any]] = None,
    *,
    now_iso: Optional[str] = None,
    counter: Optional[str] = None,
) -> Dict[str, Any]:
    """Persist the latest decision/result for one runtime subsystem in state.json."""
    ensure_state(state)
    stamp = now_iso or utc_now_iso()
    diag = state.get("diagnostics")
    if not isinstance(diag, dict):
        diag = {}
        state["diagnostics"] = diag
    entry: Dict[str, Any] = {"at": stamp}
    for key_name, value in (payload or {}).items():
        entry[str(key_name)] = _scrub_diagnostic_value(value)
    diag[key] = entry
    if counter:
        counters = diag.get("counters")
        if not isinstance(counters, dict):
            counters = {}
            diag["counters"] = counters
        counters[counter] = int(counters.get(counter) or 0) + 1
    diag["updatedAt"] = stamp
    return entry


def make_slot_key(scheduled_msk: str, label: str) -> str:
    """Return a stable slot identifier such as `2026-12-25:mon_evening`."""
    date_part = (scheduled_msk or "")[:10]
    clean_label = (label or "").strip() or "slot"
    return f"{date_part}:{clean_label}" if date_part else clean_label


def slot_from_env(environ: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    """Build a slot descriptor from the FINAL_SLOT_* environment variables."""
    import os

    env = environ if environ is not None else os.environ
    slot_key = str(env.get("FINAL_SLOT_KEY", "") or "").strip()
    label = str(env.get("FINAL_SLOT_LABEL", "") or "").strip()
    scheduled = str(env.get("FINAL_SLOT_SCHEDULED_MSK", "") or "").strip()
    kind = str(env.get("FINAL_SLOT_KIND", "") or "").strip()
    rubric = str(env.get("FINAL_SLOT_RUBRIC", "") or "").strip()
    if not slot_key and not scheduled and not label:
        return None
    if not slot_key:
        slot_key = make_slot_key(scheduled, label or kind or "slot")
    return {
        "slotKey": slot_key,
        "label": label or slot_key,
        "scheduledFor": scheduled or None,
        "scheduledMsk": scheduled or None,
        "scheduledLabel": str(env.get("FINAL_SLOT_SCHEDULED_LABEL", "") or scheduled or ""),
        "kind": kind or "main",
        "rubric": rubric or None,
    }


def is_slot_published(state: Dict[str, Any], slot_key: str) -> bool:
    """Return True only when the slot was actually published (not skipped)."""
    if not slot_key or not isinstance(state, dict):
        return False
    slots = state.get("slots") or {}
    entry = slots.get(slot_key) if isinstance(slots, dict) else None
    if isinstance(entry, dict) and str(entry.get("status") or "") == "published":
        return True
    for post in state.get("publishedPosts") or []:
        if isinstance(post, dict) and post.get("slotKey") == slot_key:
            return True
    return False


def is_post_published(state: Dict[str, Any], post_id: Optional[str]) -> bool:
    if not post_id or not isinstance(state, dict):
        return False
    for post in state.get("publishedPosts") or []:
        if isinstance(post, dict) and str(post.get("id") or "") == str(post_id):
            return True
    return False


def is_slot_handled(state: Dict[str, Any], slot_key: str) -> bool:
    slots = (state or {}).get("slots") or {}
    entry = slots.get(slot_key) if isinstance(slots, dict) else None
    if isinstance(entry, dict) and str(entry.get("status") or "") in HANDLED_STATUSES:
        return True
    # Backwards compatibility: publishedPosts may already carry slotKey.
    for post in (state or {}).get("publishedPosts") or []:
        if isinstance(post, dict) and post.get("slotKey") == slot_key:
            return True
    return False


def record_slot(
    state: Dict[str, Any],
    slot_key: str,
    status: str,
    *,
    reason: str = "",
    slot: Optional[Dict[str, Any]] = None,
    now_iso: Optional[str] = None,
    origin: str = "auto",
    channel: str = "main",
    draft_id: Optional[str] = None,
    post_id: Optional[str] = None,
    headline: Optional[str] = None,
    rubric: Optional[str] = None,
    visual_format: Optional[str] = None,
    signal_score: Any = None,
) -> Dict[str, Any]:
    ensure_state(state)
    timestamp = now_iso or utc_now_iso()
    slots = state["slots"]
    previous = slots.get(slot_key) if isinstance(slots.get(slot_key), dict) else {}
    entry: Dict[str, Any] = dict(previous)
    entry.update(
        {
            "slotKey": slot_key,
            "label": (slot or {}).get("label") or previous.get("label") or slot_key,
            "kind": (slot or {}).get("kind") or previous.get("kind") or "main",
            "rubric": rubric or (slot or {}).get("rubric") or previous.get("rubric"),
            "scheduledFor": (slot or {}).get("scheduledFor")
            or (slot or {}).get("scheduledMsk")
            or previous.get("scheduledFor"),
            "scheduledLabel": (slot or {}).get("scheduledLabel")
            or previous.get("scheduledLabel"),
            "status": status,
            "reason": reason or previous.get("reason") or "",
            "updatedAt": timestamp,
            "origin": origin or previous.get("origin") or "auto",
            "channel": channel or previous.get("channel") or "main",
        }
    )
    if draft_id:
        entry["draftId"] = draft_id
    if post_id:
        entry["postId"] = post_id
    if headline:
        entry["headline"] = headline
    if visual_format:
        entry["visualFormat"] = visual_format
    if signal_score is not None:
        entry["signalScore"] = signal_score
    history = list(entry.get("history") or [])
    history.append({"at": timestamp, "status": status, "reason": reason or ""})
    entry["history"] = history[-20:]
    slots[slot_key] = entry
    return entry


def append_published_post(
    state: Dict[str, Any],
    config: Dict[str, Any],
    post: Dict[str, Any],
    now_iso: str,
    *,
    slot: Optional[Dict[str, Any]] = None,
    origin: str = "auto",
    reason: str = "Опубликовано автоматически",
    channel: str = "main",
    post_id: Optional[str] = None,
) -> Dict[str, Any]:
    ensure_state(state)
    dedup = config.get("dedup") or {}
    max_urls = int(dedup.get("maxStoredUrls", 400))
    max_topics = int(dedup.get("maxStoredTopics", 40))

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
    headline = str(
        cover.get("headline") or post.get("topic_fingerprint") or "FinAl"
    ).strip()
    html = str(post.get("post_html") or "")
    preview = re.sub(r"<[^>]+>", "", html)
    preview = " ".join(preview.split())[:400]
    entry = {
        "id": post_id or f"post-{int(datetime.now(timezone.utc).timestamp() * 1000)}",
        "date": now_iso,
        "publishedAt": now_iso,
        "slotKey": (slot or {}).get("slotKey"),
        "slotLabel": (slot or {}).get("label") or (slot or {}).get("scheduledLabel"),
        "status": "published",
        "reason": reason,
        "origin": origin,
        "channel": channel,
        "rubric": post.get("rubric"),
        "topic_fingerprint": post.get("topic_fingerprint"),
        "headline": headline,
        "urls": normalized_urls,
        "modelUsed": post.get("modelUsed"),
        "visualFormat": post.get("visual_format") or "kpi_card",
        "signalScore": post.get("signal_score"),
        "preview": preview,
    }
    posts = list(state.get("publishedPosts") or [])
    dup_index = None
    for index, existing in enumerate(posts):
        if not isinstance(existing, dict):
            continue
        if post_id and existing.get("id") == post_id:
            dup_index = index
            break
        if (slot or {}).get("slotKey") and existing.get("slotKey") == (slot or {}).get("slotKey"):
            dup_index = index
            break
    if dup_index is None:
        posts.append(entry)
    else:
        posts[dup_index] = {**posts[dup_index], **entry}
    state["publishedPosts"] = posts[-max_topics:] if max_topics > 0 else []
    state["lastPublishedAt"] = now_iso
    if (slot or {}).get("slotKey"):
        record_slot(
            state,
            (slot or {})["slotKey"],
            "published",
            reason=reason,
            slot=slot,
            now_iso=now_iso,
            origin=origin,
            channel=channel,
            post_id=entry["id"],
            headline=headline,
            rubric=post.get("rubric"),
            visual_format=entry["visualFormat"],
            signal_score=post.get("signal_score"),
        )
    return entry


def iter_slot_entries(state: Dict[str, Any]) -> Iterable[Dict[str, Any]]:
    slots = (state or {}).get("slots") or {}
    if not isinstance(slots, dict):
        return []
    return [entry for entry in slots.values() if isinstance(entry, dict)]
