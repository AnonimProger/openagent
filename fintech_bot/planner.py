#!/usr/bin/env python3
"""Editorial scheduler for FinAl.

Maps periodic GitHub Actions runs (UTC) to Moscow-time content-plan slots:
  Mon-Fri 08:45 MSK  main post
  Tue-Thu 13:00 MSK  second main post
  Mon/Fri 19:00 MSK  second main post
  Wed/Sat           native poll
  Sun 19:00 MSK     weekly digest

Reliability model:
  * A 360-minute catch-up window plus 20 minutes of early tolerance lets a
    delayed run still publish a fresh slot.
  * Stable slot keys (`YYYY-MM-DD:label`) recorded in `state.json` make planning
    idempotent across overlapping or repeated runs.
  * Due items in the panel queue (`status=queued`) are published first through
    `mode=publish_queued` without any LLM generation — even when automatic
    content generation is disabled (`autopostEnabled=false`).
  * Anti-burst: at most one automatic publication per 150 minutes.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import state_store  # type: ignore

log = logging.getLogger("fintech.planner")

MSK = timezone(timedelta(hours=3))

SCHEDULE: Dict[int, List[Dict[str, str]]] = {
    0: [
        {"msk": "08:45", "kind": "main", "rubric": "market_fintech", "label": "mon_morning"},
        {"msk": "19:00", "kind": "main", "rubric": "deep_signal", "label": "mon_evening"},
    ],
    1: [
        {"msk": "08:45", "kind": "main", "rubric": "it_hype", "label": "tue_morning"},
        {"msk": "13:00", "kind": "main", "rubric": "market_fintech", "label": "tue_midday"},
    ],
    2: [
        {"msk": "08:45", "kind": "main", "rubric": "market_fintech", "label": "wed_morning"},
        {"msk": "13:00", "kind": "main", "rubric": "deep_signal", "label": "wed_midday"},
        {"msk": "19:00", "kind": "poll", "rubric": "poll_interactive", "label": "wed_poll"},
    ],
    3: [
        {"msk": "08:45", "kind": "main", "rubric": "it_hype", "label": "thu_morning"},
        {"msk": "13:00", "kind": "main", "rubric": "deep_signal", "label": "thu_midday"},
    ],
    4: [
        {"msk": "08:45", "kind": "main", "rubric": "market_fintech", "label": "fri_morning"},
        {"msk": "19:00", "kind": "main", "rubric": "it_hype", "label": "fri_evening"},
    ],
    5: [
        {"msk": "12:00", "kind": "poll", "rubric": "poll_interactive", "label": "sat_poll"},
    ],
    6: [
        {"msk": "19:00", "kind": "digest", "rubric": "weekly_digest", "label": "sun_digest"},
    ],
}

WINDOW_MINUTES = 360
EARLY_MINUTES = 20
ANTI_BURST_MINUTES = 150

SLOT_ALIASES = {
    "morning": ("08:45",),
    "midday": ("13:00",),
    "evening": ("19:00",),
    "poll": ("12:00", "19:00"),
    "digest": ("19:00",),
}


def _slot_dt(day_msk: datetime, hhmm: str) -> datetime:
    hour, minute = (int(x) for x in hhmm.split(":"))
    return day_msk.replace(hour=hour, minute=minute, second=0, microsecond=0)


def _slot_for_day(day_msk: datetime, kind: Optional[str] = None) -> List[Dict[str, Any]]:
    entries = SCHEDULE.get(day_msk.weekday(), [])
    result: List[Dict[str, Any]] = []
    for entry in entries:
        if kind in ("morning", "midday") and entry["msk"] != ("08:45" if kind == "morning" else "13:00"):
            continue
        if kind == "evening" and not (entry["kind"] == "main" and entry["msk"] == "19:00"):
            continue
        if kind == "poll" and entry["kind"] != "poll":
            continue
        if kind == "digest" and entry["kind"] != "digest":
            continue
        slot_dt = _slot_dt(day_msk, entry["msk"])
        slot_key = state_store.make_slot_key(slot_dt.isoformat(), entry["label"])
        result.append(
            {
                **entry,
                "scheduled_msk": slot_dt.isoformat(),
                "scheduled_utc": slot_dt.astimezone(timezone.utc).isoformat(),
                "scheduled_msk_label": f"{day_msk.strftime('%Y-%m-%d')} {entry['msk']} МСК",
                "slot_key": slot_key,
            }
        )
    return result


def upcoming_slots(
    now: Optional[datetime] = None,
    days_back: int = 2,
    days_forward: int = 8,
) -> List[Dict[str, Any]]:
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_msk = now_utc.astimezone(MSK)
    today_start = now_msk.replace(hour=0, minute=0, second=0, microsecond=0)
    result: List[Dict[str, Any]] = []
    for offset in range(-days_back, days_forward + 1):
        day = today_start + timedelta(days=offset)
        for entry in _slot_for_day(day):
            dt = datetime.fromisoformat(entry["scheduled_msk"])
            entry = dict(entry)
            entry["delta_minutes"] = round((now_msk - dt).total_seconds() / 60.0, 2)
            entry["scheduled_utc"] = dt.astimezone(timezone.utc).isoformat()
            result.append(entry)
    result.sort(key=lambda item: item["scheduled_msk"])
    return result


def next_slot(now: Optional[datetime] = None) -> Optional[Dict[str, Any]]:
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    candidates = [slot for slot in upcoming_slots(now_utc, 0, 8) if slot["delta_minutes"] <= 0]
    return max(candidates, key=lambda item: item["delta_minutes"]) if candidates else None


def last_published_at(state: Optional[Dict[str, Any]]) -> Optional[datetime]:
    if not isinstance(state, dict):
        return None
    stamps: List[datetime] = []
    parsed = state_store_parse_iso(state.get("lastPublishedAt"))
    if parsed:
        stamps.append(parsed)
    for post in state.get("publishedPosts") or []:
        if not isinstance(post, dict):
            continue
        value = state_store_parse_iso(post.get("publishedAt") or post.get("date"))
        if value:
            stamps.append(value)
    return max(stamps) if stamps else None


def state_store_parse_iso(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _handled_reason(state: Optional[Dict[str, Any]], slot_key: str) -> str:
    if not state:
        return ""
    slots = state.get("slots") if isinstance(state.get("slots"), dict) else {}
    entry = slots.get(slot_key) if isinstance(slots, dict) else None
    if isinstance(entry, dict) and str(entry.get("status") or "") in state_store.HANDLED_STATUSES:
        return f"slot_already_handled:{entry.get('status')}"
    for post in state.get("publishedPosts") or []:
        if isinstance(post, dict) and post.get("slotKey") == slot_key:
            return "slot_already_published"
    return ""


def _is_autopost_enabled(
    config: Optional[Dict[str, Any]],
    store: Optional[Dict[str, Any]] = None,
) -> bool:
    if isinstance(config, dict) and config.get("autopostEnabled") is False:
        return False
    if isinstance(store, dict):
        settings = store.get("settings")
        if isinstance(settings, dict) and settings.get("autopostEnabled") is False:
            return False
    return True


def _anti_burst_reason(
    state: Optional[Dict[str, Any]], now_utc: datetime
) -> str:
    last = last_published_at(state)
    if last is None:
        return ""
    minutes = (now_utc - last).total_seconds() / 60.0
    if minutes < ANTI_BURST_MINUTES:
        return f"anti_burst: последняя публикация {max(0, int(minutes))} мин назад (лимит {ANTI_BURST_MINUTES} мин)"
    return ""


def _queued_items(store: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    if not isinstance(store, dict):
        return []
    items = []
    for item in store.get("items") or []:
        if not isinstance(item, dict):
            continue
        if state_store_canonical(item.get("status")) == "queued":
            items.append(item)
    return items


def state_store_canonical(status: Any) -> str:
    value = str(status or "").strip()
    aliases = {
        "proposed": "proposal",
        "moderation": "draft",
        "moderation_pending": "draft",
        "submitted": "draft",
        "published_test": "published",
        "cancelled": "skipped",
    }
    return aliases.get(value, value or "proposal")


def _queue_due_dt(
    item: Dict[str, Any],
    now_msk: datetime,
    schedule_cache: Dict[str, Dict[str, Any]],
) -> Optional[datetime]:
    explicit = item.get("scheduled_at") or item.get("scheduledFor")
    if explicit:
        parsed = state_store_parse_iso(explicit)
        if parsed:
            return parsed.astimezone(MSK)
    slot_key = item.get("slotKey")
    if slot_key and slot_key in schedule_cache:
        return datetime.fromisoformat(schedule_cache[slot_key]["scheduled_msk"])
    if slot_key:
        # Slot key not present in the schedule window: treat as unknown
        # (callers skip such items unless an explicit timestamp exists).
        return None
    return None


def _date_part_to_msk(value: Any) -> Optional[datetime]:
    """Parse a date-only slot key suffix fallback into today's MSK midnight."""
    if not value:
        return None
    return state_store_parse_iso(value)


def queue_item_evaluation(
    state: Optional[Dict[str, Any]],
    item: Optional[Dict[str, Any]],
    now_utc: datetime,
    *,
    schedule_cache: Optional[Dict[str, Dict[str, Any]]] = None,
    window_minutes: int = WINDOW_MINUTES,
    allow_recent: bool = False,
) -> Dict[str, Any]:
    """Classify one queued panel item consistently for planner and control tick.

    Result states:
      * `due`          — publish now;
      * `waiting`      — scheduled in the future (early tolerance not reached);
      * `expired`      — catch-up window exceeded;
      * `handled`      — slot is already handled in state.json;
      * `unknown_slot` — slot key is not in the schedule and no explicit time;
      * `not_queued`   — item is not queued.
    """
    if not isinstance(item, dict) or state_store_canonical(item.get("status")) != "queued":
        return {"state": "not_queued", "reason": "not_queued", "delta_minutes": None}
    now_msk = now_utc.astimezone(MSK)
    if schedule_cache is None:
        schedule_cache = {
            slot["slot_key"]: slot
            for slot in upcoming_slots(now_utc, days_back=2, days_forward=10)
        }
    slot_key = str(item.get("slotKey") or "")
    explicit = item.get("scheduled_at") or item.get("scheduledFor")
    schedule_entry = schedule_cache.get(slot_key) or {}
    handled = _handled_reason(state, slot_key) if slot_key else ""
    if handled:
        return {
            "state": "handled",
            "reason": handled,
            "slot_key": slot_key,
            "slot": schedule_entry or None,
            "delta_minutes": None,
        }
    due_dt = _queue_due_dt(item, now_msk, schedule_cache)
    if due_dt is None:
        if slot_key and not explicit:
            return {
                "state": "unknown_slot",
                "reason": "slot_key_not_in_schedule",
                "slot_key": slot_key,
                "slot": None,
                "delta_minutes": None,
            }
        # No schedule at all: an unassigned queued item is ready now.
        delta = 0.0
        reason = "queued_item_due"
    else:
        delta = (now_msk - due_dt).total_seconds() / 60.0
        if delta < -EARLY_MINUTES:
            return {
                "state": "waiting",
                "reason": "scheduled_in_future",
                "slot_key": slot_key,
                "slot": schedule_entry or None,
                "delta_minutes": round(delta, 2),
                "due_dt": due_dt.isoformat(),
            }
        if delta > window_minutes and not allow_recent:
            return {
                "state": "expired",
                "reason": "catch_up_window_exceeded",
                "slot_key": slot_key,
                "slot": schedule_entry or None,
                "delta_minutes": round(delta, 2),
                "due_dt": due_dt.isoformat(),
            }
        reason = "queued_item_due"
    return {
        "state": "due",
        "reason": reason,
        "slot_key": slot_key,
        "slot": schedule_entry or None,
        "delta_minutes": round(delta, 2),
        "due_dt": due_dt.isoformat() if due_dt is not None else None,
    }


def find_due_queue_item(
    state: Optional[Dict[str, Any]],
    store: Optional[Dict[str, Any]],
    now_utc: datetime,
    *,
    window_minutes: int = WINDOW_MINUTES,
    allow_recent: bool = False,
) -> Optional[Dict[str, Any]]:
    """Return the highest-priority queued item that is due for publishing."""
    schedule_cache = {
        slot["slot_key"]: slot
        for slot in upcoming_slots(now_utc, days_back=2, days_forward=10)
    }
    candidates: List[Dict[str, Any]] = []
    for item in _queued_items(store):
        evaluation = queue_item_evaluation(
            state,
            item,
            now_utc,
            schedule_cache=schedule_cache,
            window_minutes=window_minutes,
            allow_recent=allow_recent,
        )
        if evaluation.get("state") != "due":
            continue
        item_id = str(item.get("id") or "")
        candidates.append(
            {
                "item": item,
                "id": item_id,
                "slot_key": str(item.get("slotKey") or ""),
                "slot": evaluation.get("slot") or {},
                "due_dt": evaluation.get("due_dt") or "",
                "delta_minutes": evaluation.get("delta_minutes") or 0.0,
            }
        )
    if not candidates:
        return None
    # Earliest due time wins regardless of whether the time came from a preset
    # slot, a custom slot or an explicit scheduled timestamp. Queued items with
    # no timestamp at all sort after timed ones.
    def candidate_key(candidate):
        slot = candidate.get("slot") or {}
        item = candidate.get("item") or {}
        stamp = (
            slot.get("scheduled_msk")
            or candidate.get("due_dt")
            or item.get("scheduled_at")
            or item.get("scheduledFor")
            or ""
        )
        parsed = state_store_parse_iso(stamp)
        return (
            0 if parsed is not None else 1,
            parsed.timestamp() if parsed is not None else float("inf"),
            str(item.get("createdAt") or ""),
        )

    candidates.sort(key=candidate_key)
    return candidates[0]["item"]


def _slot_result(
    chosen: Dict[str, Any],
    *,
    reason: str,
    now_msk: datetime,
    mode: str = "autopost",
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    result: Dict[str, Any] = {
        "should_run": True,
        "mode": mode,
        **chosen,
        "reason": reason,
        "now_msk": now_msk.isoformat(),
        "final_schedule_control": True,
    }
    if extra:
        result.update(extra)
    return result


def _queue_result(
    item: Dict[str, Any],
    now_msk: datetime,
    reason: str,
    slot: Optional[Dict[str, Any]] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    result: Dict[str, Any] = {
        "should_run": True,
        "mode": "publish_queued",
        "queue_item_id": item.get("id"),
        "item_id": item.get("id"),
        "slot_key": (slot or {}).get("slot_key") or item.get("slotKey") or "",
        "slot_label": (slot or {}).get("label") or item.get("slotLabel") or "",
        "slot_msk": (slot or {}).get("msk") or "",
        "scheduled_msk": (slot or {}).get("scheduled_msk") or item.get("scheduledFor") or "",
        "scheduled_msk_label": (slot or {}).get("scheduled_msk_label") or item.get("scheduledLabel") or "",
        "rubric": post.get("rubric") or item.get("rubric") or (slot or {}).get("rubric") or "auto",
        "kind": (slot or {}).get("kind") or item.get("slotKind") or "main",
        "headline": item.get("headline") or cover.get("headline") or "",
        "reason": reason,
        "now_msk": now_msk.isoformat(),
        "final_schedule_control": True,
    }
    if extra:
        result.update(extra)
    return result


def plan(
    now: Optional[datetime] = None,
    slot: str = "auto",
    force: bool = False,
    state: Optional[Dict[str, Any]] = None,
    store: Optional[Dict[str, Any]] = None,
    allow_repeat: bool = False,
    window_minutes: int = WINDOW_MINUTES,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_msk = now_utc.astimezone(MSK)
    today_start = now_msk.replace(hour=0, minute=0, second=0, microsecond=0)

    slot = (slot or "auto").strip().lower()
    if slot in ("", "auto"):
        kind_filter = None
    elif slot in SLOT_ALIASES:
        kind_filter = slot
    elif slot == "poll_interactive":
        kind_filter = "poll"
    elif slot == "weekly_digest":
        kind_filter = "digest"
    else:
        kind_filter = None

    # 1) Due queued posts from FinAl Studio always take priority.
    burst = _anti_burst_reason(state, now_utc)
    if not force or allow_repeat:
        due_item = find_due_queue_item(
            state,
            store,
            now_utc,
            window_minutes=window_minutes,
            allow_recent=False,
        )
        if due_item is not None:
            if burst and not force:
                return {
                    "should_run": False,
                    "mode": "publish_queued",
                    "queue_item_id": due_item.get("id"),
                    "reason": burst,
                    "now_msk": now_msk.isoformat(),
                    "final_schedule_control": True,
                }
            schedule_cache = {
                s["slot_key"]: s for s in upcoming_slots(now_utc, days_back=2, days_forward=10)
            }
            slot_entry = schedule_cache.get(str(due_item.get("slotKey") or "")) or None
            return _queue_result(
                due_item,
                now_msk,
                reason="queued_item_due",
                slot=slot_entry,
            )

    # 2) Automatic generation can be switched off in settings; queued posts
    #    above still publish.
    if not _is_autopost_enabled(config, store) and not force:
        return {
            "should_run": False,
            "mode": "autopost",
            "reason": "autopost_disabled",
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
            "autopostEnabled": False,
        }

    # 3) Scheduled content-plan slots.
    candidates: List[Dict[str, Any]] = []
    for offset in (-1, 0, 1):
        day = today_start + timedelta(days=offset)
        for entry in _slot_for_day(day, kind_filter):
            dt = datetime.fromisoformat(entry["scheduled_msk"])
            delta_min = (now_msk - dt).total_seconds() / 60.0
            entry = dict(entry)
            entry["delta_minutes"] = round(delta_min, 2)
            entry["handledReason"] = _handled_reason(state, entry["slot_key"])
            candidates.append(entry)

    if force:
        if not candidates:
            return {"should_run": False, "mode": "autopost", "reason": "no_slot_today", "now_msk": now_msk.isoformat()}
        chosen = min(candidates, key=lambda c: abs(c["delta_minutes"]))
        if chosen.get("handledReason") and not allow_repeat:
            return {
                "should_run": False,
                "mode": "autopost",
                **chosen,
                "reason": "slot_already_published"
                if "published" in str(chosen.get("handledReason"))
                else "slot_already_handled",
                "detail": chosen.get("handledReason"),
                "now_msk": now_msk.isoformat(),
                "final_schedule_control": True,
            }
        if burst and not allow_repeat:
            return {
                "should_run": False,
                "mode": "autopost",
                **chosen,
                "reason": burst,
                "now_msk": now_msk.isoformat(),
                "final_schedule_control": True,
            }
        return _slot_result(
            chosen,
            reason="manual_force_repeat" if allow_repeat else "manual_force",
            now_msk=now_msk,
            extra={"allow_repeat": bool(allow_repeat)},
        )

    in_window = [
        c for c in candidates if -EARLY_MINUTES <= c["delta_minutes"] <= window_minutes
    ]
    if not in_window:
        upcoming = [c for c in candidates if c["delta_minutes"] < -EARLY_MINUTES]
        return {
            "should_run": False,
            "mode": "autopost",
            "reason": "outside_schedule_window",
            "now_msk": now_msk.isoformat(),
            "upcoming": min(upcoming, key=lambda c: abs(c["delta_minutes"]), default=None),
        }

    pending = [c for c in in_window if not c.get("handledReason")]
    if not pending:
        latest = max(in_window, key=lambda c: c["delta_minutes"])
        return {
            "should_run": False,
            "mode": "autopost",
            **latest,
            "reason": "slot_already_published",
            "detail": latest.get("handledReason"),
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
        }

    if burst:
        latest = max(pending, key=lambda c: c["delta_minutes"])
        return {
            "should_run": False,
            "mode": "autopost",
            **latest,
            "reason": burst,
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
        }

    chosen = min(pending, key=lambda c: abs(c["delta_minutes"]))
    return _slot_result(chosen, reason="schedule_window", now_msk=now_msk, mode="autopost")


def write_github_output(path: str, result: Dict[str, Any]) -> None:
    if not path:
        return
    lines = [
        f"should_run={'true' if result.get('should_run') else 'false'}",
        f"mode={result.get('mode') or 'autopost'}",
        f"queue_item_id={result.get('queue_item_id') or ''}",
        f"rubric_hint={result.get('rubric') or 'auto'}",
        f"post_kind={result.get('kind') or 'skip'}",
        f"slot_label={result.get('label') or ''}",
        f"slot_msk={result.get('msk') or ''}",
        f"slot_key={result.get('slot_key') or ''}",
        f"scheduled_msk={result.get('scheduled_msk') or ''}",
        f"scheduled_label={result.get('scheduled_msk_label') or ''}",
        f"skip_reason={result.get('reason') or ''}",
    ]
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def load_config(path: Optional[Path]) -> Dict[str, Any]:
    if not path or not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="FinAl editorial slot planner")
    parser.add_argument("--now", default="", help="Override current UTC time (ISO)")
    parser.add_argument("--slot", default="auto", help="auto|morning|midday|evening|poll|digest")
    parser.add_argument("--force", action="store_true", help="Ignore time window (manual run)")
    parser.add_argument("--allow-repeat", action="store_true", help="Permit manual repost of a handled slot")
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--store", default=str(script_dir / "panel_store.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--window-minutes", type=int, default=WINDOW_MINUTES)
    parser.add_argument("--github-output", default="", help="Path to $GITHUB_OUTPUT")
    parser.add_argument("--output", default="", help="Optional JSON report path")
    args = parser.parse_args()

    now: Optional[datetime] = None
    if args.now:
        now = datetime.fromisoformat(args.now.replace("Z", "+00:00"))
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
    slot = args.slot or os.environ.get("INPUT_SLOT", "auto")
    force = args.force or str(os.environ.get("INPUT_FORCE", "")).strip().lower() in ("true", "1", "yes")
    allow_repeat = args.allow_repeat or str(os.environ.get("INPUT_ALLOW_REPEAT", "")).strip().lower() in ("true", "1", "yes")

    state = state_store.load_state(Path(args.state)) if args.state else None
    store = None
    if args.store and Path(args.store).exists():
        try:
            store = json.loads(Path(args.store).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            store = None
    config = load_config(Path(args.config)) if args.config else {}
    window = int(os.environ.get("FINAL_SLOT_WINDOW_MINUTES", args.window_minutes) or args.window_minutes)
    result = plan(
        now=now,
        slot=slot,
        force=force,
        state=state,
        store=store,
        allow_repeat=allow_repeat,
        window_minutes=window,
        config=config,
    )
    write_github_output(args.github_output, result)
    if args.output:
        Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    log.info(
        "Plan: should_run=%s mode=%s kind=%s rubric=%s reason=%s",
        result.get("should_run"),
        result.get("mode"),
        result.get("kind"),
        result.get("rubric"),
        result.get("reason"),
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
