#!/usr/bin/env python3
"""Persistent panel store + public dashboard snapshot for FinAl.

`fintech_bot/panel_store.json` is the editable source of truth for AI
proposals, manual posts and the publication queue.  `final_panel.json` at the
repository root is a read-only snapshot served to the static web panel when
the live Worker API is not configured.
"""

from __future__ import annotations

import copy
import json
import os
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    import planner
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import planner, state_store  # type: ignore

MSK = timezone(timedelta(hours=3))
DEFAULT_STORE: Dict[str, Any] = {"version": 1, "updatedAt": None, "items": []}

STATUS_LABELS = {
    "proposed": "Предложение ИИ",
    "regenerating": "Перегенерируется",
    "queued": "В очереди",
    "moderation": "На модерации",
    "moderation_pending": "На модерации",
    "submitted": "На модерации",
    "publishing": "Публикуется",
    "published": "Опубликован",
    "published_test": "Отправлен в тест",
    "skipped": "Отклонён",
    "cancelled": "Отменён",
    "failed": "Ошибка",
}

# How long a post remains editorially useful after it was generated.
RELEVANCE_TTL_HOURS = {
    "main": 24,
    "poll": 48,
    "digest": 72,
    "manual": 72,
}


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def parse_iso(value: Any) -> Optional[datetime]:
    if not value:
        return None
    if isinstance(value, datetime):
        dt = value
    else:
        try:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except (ValueError, TypeError):
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def make_item_id(prefix: str = "post") -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    return f"{prefix}-{stamp}-{secrets.token_hex(2)}"


def load_store(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return copy.deepcopy(DEFAULT_STORE)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return copy.deepcopy(DEFAULT_STORE)
    if not isinstance(data, dict):
        return copy.deepcopy(DEFAULT_STORE)
    items = data.get("items")
    if not isinstance(items, list):
        data["items"] = []
    data.setdefault("version", 1)
    data.setdefault("updatedAt", None)
    return data


def save_store(path: Path, store: Dict[str, Any], now: Optional[datetime] = None) -> None:
    store["version"] = int(store.get("version") or 1)
    store["updatedAt"] = iso(now or now_utc())
    if not isinstance(store.get("items"), list):
        store["items"] = []
    state_store.atomic_write_json(path, store)


def find_item(store: Dict[str, Any], item_id: str) -> Optional[Dict[str, Any]]:
    for item in store.get("items") or []:
        if isinstance(item, dict) and item.get("id") == item_id:
            return item
    return None


def add_item(store: Dict[str, Any], item: Dict[str, Any], path: Optional[Path] = None) -> Dict[str, Any]:
    store.setdefault("items", []).append(item)
    if path is not None:
        save_store(path, store)
    return item


def record_history(item: Dict[str, Any], status: str, reason: str, at: Optional[str] = None) -> None:
    history = list(item.get("history") or [])
    history.append({"at": at or iso(now_utc()), "status": status, "reason": reason})
    item["history"] = history[-30:]


def headline_of(post: Dict[str, Any]) -> str:
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    return str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl").strip()


def strip_html(value: Any) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", str(value or ""))).strip()


def derive_slot_kind(item: Dict[str, Any]) -> str:
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    rubric = str(post.get("rubric") or "")
    if rubric == "poll_interactive" or post.get("visual_format") == "poll":
        return "poll"
    if rubric == "weekly_digest":
        return "digest"
    if item.get("origin") == "manual":
        return "manual"
    return "main"


def normalize_item(item: Dict[str, Any]) -> Dict[str, Any]:
    item = dict(item)
    item.setdefault("id", make_item_id())
    item.setdefault("status", "proposed")
    item.setdefault("origin", "ai")
    item.setdefault("createdAt", iso(now_utc()))
    item.setdefault("updatedAt", item.get("createdAt"))
    item.setdefault("history", [])
    item.setdefault("media", {})
    post = item.get("post")
    if not isinstance(post, dict):
        post = {}
    post.setdefault("should_post", True)
    post.setdefault("post_html", item.get("text") or "")
    post.setdefault("source_urls", [])
    post.setdefault("cover", {"headline": item.get("headline") or post.get("topic_fingerprint") or "FinAl"})
    item["post"] = post
    item["headline"] = str(item.get("headline") or headline_of(post))
    item.setdefault("textPreview", strip_html(post.get("post_html"))[:400])
    item.setdefault("text", strip_html(post.get("post_html")))
    return item


def relevance_for(item: Dict[str, Any], now: Optional[datetime] = None) -> Dict[str, Any]:
    now_dt = now or now_utc()
    status = str(item.get("status") or "")
    if status in ("published", "published_test"):
        return {"relevant": True, "expired": False, "label": "Опубликован", "reason": ""}
    if status in ("skipped", "failed"):
        return {"relevant": False, "expired": True, "label": "Закрыт", "reason": item.get("statusReason") or ""}
    created = parse_iso(item.get("createdAt")) or now_dt
    expires = parse_iso(item.get("expiresAt"))
    if expires is None:
        ttl_hours = int(item.get("relevanceHours") or RELEVANCE_TTL_HOURS.get(derive_slot_kind(item), 24))
        expires = created + timedelta(hours=ttl_hours)
    if now_dt > expires:
        return {
            "relevant": False,
            "expired": True,
            "label": "Устарел",
            "expiresAt": iso(expires),
            "reason": f"Срок актуальности истёк {expires.astimezone(MSK).strftime('%d.%m %H:%M')} МСК",
        }
    left = expires - now_dt
    hours = max(0.0, round(left.total_seconds() / 3600.0, 1))
    return {
        "relevant": True,
        "expired": False,
        "label": f"Актуален ещё {hours:g} ч",
        "expiresAt": iso(expires),
        "reason": "",
    }


def raw_media_base() -> str:
    repo = (os.environ.get("GITHUB_REPOSITORY") or "AnonimProger/openagent").strip()
    branch = (os.environ.get("PANEL_BRANCH") or "main").strip()
    override = (os.environ.get("PANEL_RAW_BASE") or "").strip()
    if override:
        return override.rstrip("/")
    return f"https://raw.githubusercontent.com/{repo}/{branch}"


def resolve_media(media: Any) -> Dict[str, Any]:
    if not isinstance(media, dict):
        return {}
    resolved = dict(media)
    ref = str(resolved.get("ref") or "").strip()
    if ref and not ref.startswith(("http://", "https://", "data:")):
        resolved["url"] = f"{raw_media_base()}/{ref.lstrip('/')}"
    elif ref:
        resolved["url"] = ref
    return resolved


def enrich_item(item: Dict[str, Any], now: Optional[datetime] = None) -> Dict[str, Any]:
    normalized = normalize_item(item)
    normalized["relevance"] = relevance_for(normalized, now)
    normalized["statusLabel"] = STATUS_LABELS.get(str(normalized.get("status")), str(normalized.get("status")))
    post = normalized.get("post") or {}
    normalized["rubric"] = normalized.get("rubric") or post.get("rubric")
    normalized["rubricLabel"] = normalized.get("rubricLabel") or post.get("rubric_label")
    normalized["visualFormat"] = normalized.get("visualFormat") or post.get("visual_format")
    normalized["signalScore"] = normalized.get("signalScore", post.get("signal_score"))
    normalized["sourceUrls"] = normalized.get("sourceUrls") or post.get("source_urls") or []
    normalized["media"] = resolve_media(normalized.get("media"))
    return normalized


def schedule_overview(
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    now_dt = now or now_utc()
    slots_state = (state or {}).get("slots") if isinstance((state or {}).get("slots"), dict) else {}
    items = [it for it in (store or {}).get("items") or [] if isinstance(it, dict)]
    queue_by_slot: Dict[str, Dict[str, Any]] = {}
    for item in items:
        slot_key = item.get("slotKey")
        if slot_key and item.get("status") == "queued":
            queue_by_slot[slot_key] = item

    result: List[Dict[str, Any]] = []
    for slot in planner.upcoming_slots(now_dt, days_back=1, days_forward=7):
        key = slot["slot_key"]
        delta = float(slot["delta_minutes"])
        entry = slots_state.get(key) if isinstance(slots_state, dict) else None
        queued = queue_by_slot.get(key)
        record: Dict[str, Any] = {
            **slot,
            "status": "upcoming",
            "statusLabel": "Запланирован",
            "reason": "",
            "source": "schedule",
        }
        if isinstance(entry, dict):
            status = str(entry.get("status") or "unknown")
            record.update(
                {
                    "status": status,
                    "statusLabel": STATUS_LABELS.get(status, status),
                    "reason": entry.get("reason") or "",
                    "updatedAt": entry.get("updatedAt"),
                    "draftId": entry.get("draftId"),
                    "postId": entry.get("postId"),
                    "source": "state",
                }
            )
        elif queued is not None:
            record.update(
                {
                    "status": "queued",
                    "statusLabel": "В очереди",
                    "reason": "Слот занят постом из очереди панели",
                    "itemId": queued.get("id"),
                    "source": "queue",
                }
            )
        elif delta > planner.WINDOW_MINUTES:
            record.update(
                {
                    "status": "missed",
                    "statusLabel": "Пропущен",
                    "reason": "Окно публикации истекло — слот не был обработан",
                }
            )
        elif delta >= -planner.EARLY_MINUTES:
            record.update(
                {
                    "status": "due",
                    "statusLabel": "Ожидает публикации",
                    "reason": "Слот активен, ждёт ближайший запуск планировщика",
                }
            )
        result.append(record)
    return result


def _find_matching_item(items: List[Dict[str, Any]], post: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    slot_key = post.get("slotKey")
    post_id = post.get("id")
    for item in items:
        if not isinstance(item, dict):
            continue
        if post_id and item.get("id") == post_id:
            return item
        if slot_key and item.get("slotKey") == slot_key and item.get("status") in ("moderation", "queued", "published", "published_test"):
            return item
        if post_id and item.get("draftId") and f"mod-{item.get('draftId')}" == post_id:
            return item
    return None


def build_snapshot(
    state_path: Path,
    store_path: Path,
    config_path: Optional[Path],
    output_path: Path,
    now: Optional[datetime] = None,
    worker_url: str = "",
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    state = state_store.load_state(state_path)
    store = load_store(store_path)
    config: Dict[str, Any] = {}
    if config_path and config_path.exists():
        try:
            config = json.loads(config_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            config = {}

    items: List[Dict[str, Any]] = [normalize_item(item) for item in store.get("items") or [] if isinstance(item, dict)]
    by_id = {item["id"]: item for item in items}

    # Overlay authoritative state statuses from Telegram/moderation callbacks.
    slots_state = state.get("slots") if isinstance(state.get("slots"), dict) else {}
    for item in items:
        slot_key = item.get("slotKey")
        entry = slots_state.get(slot_key) if slot_key and isinstance(slots_state, dict) else None
        if not isinstance(entry, dict):
            continue
        status = str(entry.get("status") or "")
        if status == "published" and item.get("status") != "published":
            item["status"] = "published"
            item["publishedAt"] = entry.get("updatedAt") or item.get("publishedAt")
            item["statusReason"] = entry.get("reason") or "Опубликовано"
            if entry.get("draftId"):
                item["draftId"] = entry.get("draftId")
            record_history(item, "published", item["statusReason"], entry.get("updatedAt"))
        elif status in ("skipped", "cancelled") and item.get("status") in ("moderation", "queued"):
            item["status"] = "skipped"
            item["statusReason"] = entry.get("reason") or "Слот пропущен"
            record_history(item, "skipped", item["statusReason"], entry.get("updatedAt"))
        elif status == "moderation_pending" and item.get("status") not in ("moderation", "skipped", "cancelled"):
            item["status"] = "moderation"
            item["statusReason"] = entry.get("reason") or "Отправлено на модерацию"
            if entry.get("draftId"):
                item["draftId"] = entry.get("draftId")

    # Published posts created directly by the scheduler live in state.json.
    for post in state.get("publishedPosts") or []:
        if not isinstance(post, dict):
            continue
        match = _find_matching_item(items, post)
        if match:
            match["status"] = "published"
            match.setdefault("publishedAt", post.get("publishedAt") or post.get("date"))
            continue
        synth = {
            "id": post.get("id") or f"state-{post.get('slotKey') or post.get('date')}",
            "status": "published",
            "origin": post.get("origin") or "auto",
            "createdAt": post.get("publishedAt") or post.get("date"),
            "updatedAt": post.get("publishedAt") or post.get("date"),
            "publishedAt": post.get("publishedAt") or post.get("date"),
            "slotKey": post.get("slotKey"),
            "slotLabel": post.get("slotLabel"),
            "headline": post.get("headline") or post.get("topic_fingerprint") or "FinAl",
            "statusReason": post.get("reason") or "Опубликовано автоматически",
            "rubric": post.get("rubric"),
            "visualFormat": post.get("visualFormat"),
            "signalScore": post.get("signalScore"),
            "textPreview": post.get("preview") or "",
            "post": {
                "should_post": True,
                "rubric": post.get("rubric"),
                "topic_fingerprint": post.get("topic_fingerprint"),
                "post_html": f"<p>{post.get('preview') or ''}</p>" if post.get("preview") else "",
                "source_urls": post.get("urls") or [],
                "cover": {"headline": post.get("headline") or "FinAl"},
                "visual_format": post.get("visualFormat") or "plain_text",
                "signal_score": post.get("signalScore"),
            },
            "sourceUrls": post.get("urls") or [],
            "media": {},
        }
        items.append(normalize_item(synth))
        by_id[items[-1]["id"]] = items[-1]

    # Skipped/moderation slots that were never stored as panel items still
    # deserve a visible history entry with an explanation.
    for slot_key, entry in (slots_state or {}).items():
        if not isinstance(entry, dict):
            continue
        if any(
            item.get("slotKey") == slot_key
            and item.get("status") in ("published", "skipped", "moderation", "queued")
            for item in items
        ):
            continue
        status = str(entry.get("status") or "")
        mapped = {
            "moderation_pending": "moderation",
            "cancelled": "skipped",
            "submitted": "moderation",
        }.get(status, status)
        if mapped not in ("moderation", "skipped", "failed", "published"):
            continue
        synth = {
            "id": f"slot-{slot_key}",
            "status": mapped,
            "origin": entry.get("origin") or "auto",
            "createdAt": entry.get("updatedAt"),
            "updatedAt": entry.get("updatedAt"),
            "slotKey": slot_key,
            "slotLabel": entry.get("scheduledLabel") or slot_key,
            "headline": entry.get("headline") or f"Слот {slot_key}",
            "statusReason": entry.get("reason") or "",
            "draftId": entry.get("draftId"),
            "rubric": entry.get("rubric"),
            "visualFormat": entry.get("visualFormat"),
            "signalScore": entry.get("signalScore"),
            "post": {
                "should_post": True,
                "rubric": entry.get("rubric"),
                "post_html": "",
                "cover": {"headline": entry.get("headline") or slot_key},
                "visual_format": entry.get("visualFormat") or "plain_text",
            },
            "sourceUrls": [],
            "media": {},
        }
        items.append(normalize_item(synth))
        by_id[items[-1]["id"]] = items[-1]

    enriched = [enrich_item(item, now_dt) for item in items]
    enriched.sort(key=lambda it: str(it.get("updatedAt") or it.get("createdAt") or ""), reverse=True)
    schedule = schedule_overview(state, store, now_dt)
    counts: Dict[str, int] = {}
    for item in enriched:
        counts[str(item.get("status"))] = counts.get(str(item.get("status")), 0) + 1
    next_slots = [s for s in schedule if s.get("status") in ("upcoming", "due")]
    pending_moderation = counts.get("moderation", 0)
    if not worker_url:
        worker_url = (
            os.environ.get("PANEL_WORKER_URL", "").strip()
            or os.environ.get("MODERATION_WORKER_URL", "").strip()
        )
    snapshot = {
        "version": 1,
        "generatedAt": iso(now_dt),
        "channel": {
            "name": config.get("brandName") or "FinAl",
            "handle": config.get("channelHandle") or "@StonksFinAl",
            "tagline": config.get("brandTagline") or "FINTECH • РЫНОК • IT",
        },
        "workerUrl": worker_url or "",
        "items": enriched,
        "schedule": schedule,
        "stats": {
            "counts": counts,
            "total": len(enriched),
            "pendingModeration": pending_moderation,
            "nextSlot": next_slots[0] if next_slots else None,
            "lastPublishedAt": state.get("lastPublishedAt"),
            "lastRunAt": state.get("lastRunAt"),
            "slotsTracked": len(slots_state),
        },
        "moderationSettings": {
            "enabled": bool((config.get("moderation") or {}).get("enabled", False)),
            "autoPublishMinutes": (config.get("moderation") or {}).get("autoPublishMinutes", 90),
            "autoCancelMinutes": (config.get("moderation") or {}).get("autoCancelMinutes", 120),
        },
    }
    state_store.atomic_write_json(output_path, snapshot)
    return snapshot


def register_moderation_item(
    store_path: Path,
    post: Dict[str, Any],
    clean_html: str,
    draft_id: str,
    *,
    slot: Optional[Dict[str, Any]] = None,
    origin: str = "auto",
    status_reason: str = "Отправлено на модерацию в Telegram",
    snapshot_path: Optional[Path] = None,
    state_path: Optional[Path] = None,
    config_path: Optional[Path] = None,
) -> Dict[str, Any]:
    store = load_store(store_path)
    existing = None
    for item in store.get("items") or []:
        if isinstance(item, dict) and item.get("draftId") == draft_id:
            existing = item
            break
    item_id = existing.get("id") if existing else f"mod-{draft_id}"
    now = now_utc()
    media: Dict[str, Any] = {}
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    visual_format = post.get("visual_format") or "plain_text"
    if visual_format == "video_chart":
        media = {"type": "video", "ref": f"worker-preview:{draft_id}"}
    elif visual_format not in ("plain_text", "poll"):
        media = {"type": "image", "ref": f"worker-preview:{draft_id}"}
    item = normalize_item(
        {
            "id": item_id,
            "status": "moderation",
            "origin": origin,
            "createdAt": (existing or {}).get("createdAt") or iso(now),
            "updatedAt": iso(now),
            "slotKey": (slot or {}).get("slotKey"),
            "slotLabel": (slot or {}).get("label") or (slot or {}).get("scheduledLabel"),
            "headline": headline_of(post),
            "statusReason": status_reason,
            "draftId": draft_id,
            "post": post,
            "text": strip_html(clean_html)[:4000],
            "textPreview": strip_html(clean_html)[:400],
            "media": media,
            "sourceUrls": post.get("source_urls") or [],
            "rubric": post.get("rubric"),
            "rubricLabel": post.get("rubric_label"),
            "visualFormat": visual_format,
            "signalScore": post.get("signal_score"),
            "rationale": "Сгенерировано планировщиком и отправлено в FinAlTesting на премодерацию.",
            "history": (existing or {}).get("history") or [],
        }
    )
    record_history(item, "moderation", status_reason, iso(now))
    if existing is not None:
        store["items"][store["items"].index(existing)] = item
    else:
        store.setdefault("items", []).append(item)
    save_store(store_path, store, now)
    if snapshot_path is not None:
        build_snapshot(
            state_path or store_path.with_name("state.json"),
            store_path,
            config_path or store_path.with_name("config.json"),
            snapshot_path,
            now=now,
        )
    return item


def update_item_status(
    store: Dict[str, Any],
    item: Dict[str, Any],
    status: str,
    reason: str,
    *,
    now: Optional[datetime] = None,
) -> None:
    stamp = iso(now or now_utc())
    item["status"] = status
    item["statusReason"] = reason
    item["updatedAt"] = stamp
    record_history(item, status, reason, stamp)
    if status == "published":
        item["publishedAt"] = stamp
