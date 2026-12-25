#!/usr/bin/env python3
"""Persistent panel store for FinAl Studio.

`fintech_bot/panel_store.json` is the editable source of truth for AI
proposals, drafts, manual posts and the publication queue.  Media is never
committed to Git: items reference private draft-release assets via
`media.asset_id` and are served through `/api/final/media?asset_id=...`.
"""

from __future__ import annotations

import copy
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import state_store  # type: ignore

MSK = timezone(timedelta(hours=3))
DEFAULT_STORE: Dict[str, Any] = {
    "version": 1,
    "updatedAt": None,
    "items": [],
    "settings": {},
}

STATUS_LABELS = {
    "proposal": "Предложение ИИ",
    "draft": "Черновик",
    "queued": "В очереди",
    "publishing": "Публикуется",
    "published": "Опубликован",
    "skipped": "Отклонён",
    "failed": "Ошибка",
}

STATUS_ALIASES = {
    "proposed": "proposal",
    "moderation": "draft",
    "moderation_pending": "draft",
    "submitted": "draft",
    "published_test": "published",
    "cancelled": "skipped",
}

RELEVANCE_LABELS = {
    "actual": "Актуально",
    "aging": "Скоро устареет",
    "stale": "Устарело",
}

ACTUAL_HOURS = 18
AGING_HOURS = 48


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


def normalize_status(status: Any) -> str:
    value = str(status or "").strip()
    if not value:
        return "proposal"
    return STATUS_ALIASES.get(value, value)


def canonical_status(status: Any) -> str:
    value = normalize_status(status)
    return value if value in STATUS_LABELS else (value or "proposal")


def load_store(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return copy.deepcopy(DEFAULT_STORE)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return copy.deepcopy(DEFAULT_STORE)
    if not isinstance(data, dict):
        return copy.deepcopy(DEFAULT_STORE)
    if not isinstance(data.get("items"), list):
        data["items"] = []
    if not isinstance(data.get("settings"), dict):
        data["settings"] = {}
    data.setdefault("version", 1)
    data.setdefault("updatedAt", None)
    return data


def save_store(path: Path, store: Dict[str, Any], now: Optional[datetime] = None) -> None:
    store["version"] = int(store.get("version") or 1)
    store["updatedAt"] = iso(now or now_utc())
    if not isinstance(store.get("items"), list):
        store["items"] = []
    if not isinstance(store.get("settings"), dict):
        store["settings"] = {}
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


def record_diagnostics(
    store: Dict[str, Any],
    key: str,
    payload: Optional[Dict[str, Any]] = None,
    *,
    now: Optional[datetime] = None,
    counter: Optional[str] = None,
) -> Dict[str, Any]:
    """Persist the latest control/queue action diagnostics in panel_store.json."""
    stamp = iso(now or now_utc())
    diag = store.get("diagnostics")
    if not isinstance(diag, dict):
        diag = {}
        store["diagnostics"] = diag
    entry: Dict[str, Any] = {"at": stamp}
    for key_name, value in (payload or {}).items():
        entry[str(key_name)] = state_store.scrub_diagnostic_value(value)
    diag[key] = entry
    if counter:
        counters = diag.get("counters")
        if not isinstance(counters, dict):
            counters = {}
            diag["counters"] = counters
        counters[counter] = int(counters.get(counter) or 0) + 1
    diag["updatedAt"] = stamp
    return entry


def record_history(item: Dict[str, Any], status: str, reason: str, at: Optional[str] = None) -> None:
    history = list(item.get("history") or [])
    history.append({"at": at or iso(now_utc()), "status": status, "reason": reason})
    item["history"] = history[-50:]


def headline_of(post: Dict[str, Any]) -> str:
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    return str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl").strip()


def strip_html(value: Any) -> str:
    return re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", str(value or ""))).strip()


def derive_slot_kind(item: Dict[str, Any]) -> str:
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    rubric = str(post.get("rubric") or item.get("rubric") or "")
    visual_format = post.get("visual_format") or item.get("visualFormat")
    if rubric == "poll_interactive" or visual_format == "poll":
        return "poll"
    if rubric == "weekly_digest":
        return "digest"
    if item.get("origin") == "manual":
        return "manual"
    return "main"


def parse_validity_hours(item: Dict[str, Any]) -> int:
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    if derive_slot_kind(item) == "poll":
        return 48
    return 24


def normalize_item(item: Dict[str, Any]) -> Dict[str, Any]:
    item = dict(item or {})
    item.setdefault("id", make_item_id())
    item["status"] = canonical_status(item.get("status"))
    item.setdefault("origin", "ai")
    item.setdefault("createdAt", iso(now_utc()))
    item.setdefault("updatedAt", item.get("createdAt"))
    item.setdefault("history", [])
    if not isinstance(item.get("media"), dict):
        item["media"] = {}
    post = item.get("post")
    if not isinstance(post, dict):
        post = {}
    post = dict(post)
    post.setdefault("should_post", True)
    if not isinstance(post.get("post_html"), str):
        post["post_html"] = item.get("text") or ""
    if not isinstance(post.get("source_urls"), list):
        post["source_urls"] = []
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    cover = dict(cover)
    if not cover.get("headline"):
        cover["headline"] = item.get("headline") or post.get("topic_fingerprint") or "FinAl"
    post["cover"] = cover
    if not post.get("visual_format"):
        post["visual_format"] = item.get("visualFormat") or (
            "poll"
            if str(post.get("rubric") or "") == "poll_interactive"
            else "kpi_card"
        )
    item["post"] = post
    if not item.get("headline"):
        item["headline"] = headline_of(post)
    if not item.get("text"):
        item["text"] = strip_html(post.get("post_html"))
    if not item.get("textPreview"):
        item["textPreview"] = str(item.get("text") or strip_html(post.get("post_html")))[:400]
    if not item.get("decision_reason"):
        item["decision_reason"] = str(
            item.get("statusReason") or item.get("rationale") or ""
        )
    if not item.get("statusReason"):
        item["statusReason"] = item.get("decision_reason") or ""
    media = dict(item.get("media") or {})
    asset_id = media.get("asset_id") or media.get("assetId")
    if asset_id:
        media["asset_id"] = str(asset_id)
        media["url"] = f"/api/final/media?asset_id={media['asset_id']}"
        media["preview"] = media["url"]
    item["media"] = media
    return item


def published_fingerprints(state: Optional[Dict[str, Any]]) -> set:
    result = set()
    for post in (state or {}).get("publishedPosts") or []:
        if not isinstance(post, dict):
            continue
        fp = str(post.get("topic_fingerprint") or post.get("headline") or "").strip().lower()
        if fp:
            result.add(fp)
    return result


def relevance_for(
    item: Dict[str, Any],
    now: Optional[datetime] = None,
    published: Optional[set] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    status = canonical_status(item.get("status"))
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    fingerprint = str(
        post.get("topic_fingerprint") or item.get("topic_fingerprint") or item.get("headline") or ""
    ).strip().lower()
    if status == "published":
        return {
            "level": "actual",
            "relevant": True,
            "expired": False,
            "label": RELEVANCE_LABELS["actual"],
            "reason": "Пост уже опубликован",
        }
    if status in ("skipped", "failed"):
        return {
            "level": "stale",
            "relevant": False,
            "expired": True,
            "label": RELEVANCE_LABELS["stale"],
            "reason": str(item.get("decision_reason") or item.get("statusReason") or "Пост закрыт и не будет опубликован"),
        }
    if published and fingerprint and fingerprint in published:
        return {
            "level": "stale",
            "relevant": False,
            "expired": True,
            "label": RELEVANCE_LABELS["stale"],
            "reason": "Тема уже публиковалась в канале — нужен новый повод",
        }
    created = parse_iso(item.get("createdAt"))
    age_hours = (
        max(0.0, (now_dt - created).total_seconds() / 3600.0) if created is not None else 0.0
    )
    base: Dict[str, Any] = {
        "relevant": True,
        "expired": False,
        "ageHours": round(age_hours, 1),
    }
    if age_hours < ACTUAL_HOURS:
        return {
            **base,
            "level": "actual",
            "label": RELEVANCE_LABELS["actual"],
            "reason": "Свежая тема: меньше 18 часов с момента подготовки",
        }
    if age_hours <= AGING_HOURS:
        return {
            **base,
            "level": "aging",
            "label": RELEVANCE_LABELS["aging"],
            "reason": "Теме 18–48 часов: публиковать можно, но лучше не тянуть",
        }
    return {
        **base,
        "level": "stale",
        "relevant": False,
        "expired": True,
        "label": RELEVANCE_LABELS["stale"],
        "reason": "Теме больше 48 часов — для канала это уже не новость",
    }


def resolve_media(media: Any) -> Dict[str, Any]:
    if not isinstance(media, dict):
        return {}
    resolved = dict(media)
    asset_id = resolved.get("asset_id") or resolved.get("assetId")
    if asset_id:
        resolved["asset_id"] = str(asset_id)
        resolved["url"] = f"/api/final/media?asset_id={resolved['asset_id']}"
        resolved["preview"] = resolved["url"]
    return resolved


def enrich_item(
    item: Dict[str, Any],
    now: Optional[datetime] = None,
    published: Optional[set] = None,
) -> Dict[str, Any]:
    normalized = normalize_item(item)
    normalized["status"] = canonical_status(normalized.get("status"))
    normalized["statusLabel"] = STATUS_LABELS.get(
        normalized["status"], str(normalized.get("status"))
    )
    normalized["relevance"] = relevance_for(normalized, now, published)
    normalized["decision_reason"] = str(
        normalized.get("decision_reason") or normalized.get("statusReason") or ""
    )
    if not isinstance(normalized.get("signal_breakdown"), dict):
        post = normalized.get("post") or {}
        normalized["signal_breakdown"] = (
            post.get("signal_breakdown") if isinstance(post.get("signal_breakdown"), dict) else None
        )
    if not isinstance(normalized.get("verifier_report"), dict):
        post = normalized.get("post") or {}
        normalized["verifier_report"] = (
            post.get("verifier_report") if isinstance(post.get("verifier_report"), dict) else None
        )
    post = normalized.get("post") or {}
    normalized["rubric"] = normalized.get("rubric") or post.get("rubric")
    normalized["rubricLabel"] = (
        normalized.get("rubricLabel") or post.get("rubric_label") or normalized.get("rubric")
    )
    normalized["visualFormat"] = normalized.get("visualFormat") or post.get("visual_format")
    normalized["signalScore"] = normalized.get("signalScore", post.get("signal_score"))
    normalized["sourceUrls"] = normalized.get("sourceUrls") or post.get("source_urls") or []
    normalized["media"] = resolve_media(normalized.get("media"))
    return normalized


def update_item_status(
    store: Dict[str, Any],
    item: Dict[str, Any],
    status: str,
    reason: str,
    *,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    stamp = iso(now or now_utc())
    canonical = canonical_status(status)
    item["status"] = canonical
    item["statusReason"] = reason
    item["decision_reason"] = reason
    item["updatedAt"] = stamp
    if canonical == "published":
        item["publishedAt"] = stamp
    record_history(item, canonical, reason, stamp)
    return item


def schedule_overview(
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    """Build a lightweight schedule view for CLI/debug output."""
    try:
        import planner
    except ImportError:  # pragma: no cover
        from fintech_bot import planner  # type: ignore

    now_dt = now or now_utc()
    slots_state = (state or {}).get("slots") if isinstance((state or {}).get("slots"), dict) else {}
    items = [it for it in (store or {}).get("items") or [] if isinstance(it, dict)]
    queue_by_slot: Dict[str, Dict[str, Any]] = {}
    for item in items:
        slot_key = item.get("slotKey")
        if slot_key and canonical_status(item.get("status")) == "queued":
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
        }
        if isinstance(entry, dict):
            status = canonical_status(entry.get("status"))
            record.update(
                {
                    "status": status,
                    "statusLabel": STATUS_LABELS.get(status, status),
                    "reason": entry.get("reason") or "",
                    "updatedAt": entry.get("updatedAt"),
                    "itemId": entry.get("postId"),
                }
            )
        elif queued is not None:
            record.update(
                {
                    "status": "queued",
                    "statusLabel": "В очереди",
                    "reason": "Слот занят постом из очереди панели",
                    "itemId": queued.get("id"),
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
