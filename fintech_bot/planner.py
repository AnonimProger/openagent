#!/usr/bin/env python3
"""Editorial scheduler for FinAl v2.

Maps periodic GitHub Actions runs (UTC) to Moscow-time content-plan slots:
  Mon-Fri 08:45 MSK  main post (1 per weekday)
  Tue-Thu 13:00 MSK  second main post
  Mon/Fri 19:00 MSK  second main post
  Wed     19:00 MSK  native poll
  Sat     12:00 MSK  native poll
  Sun     19:00 MSK  weekly digest

Total: 10 main posts + 2 polls + 1 digest per week.

Reliability model:
  * The workflow runs every 10 minutes instead of relying on one cron entry per
    slot. Any delayed run inside a 180-minute catch-up window can publish the
    slot.
  * Every slot has a stable key (`YYYY-MM-DD:label`). `state.json` records the
    status for every handled slot, so repeated or overlapping runs never
    publish the same slot twice.
  * Queued posts from the web panel reserve their slot and are published by
    `final-control.yml`; planner skips slots that belong to a queued item.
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

# weekday (Mon=0) -> list of scheduled slots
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

# Delayed GitHub Actions runs and backup watchdogs can still catch a slot for
# up to three hours. Beyond that the news is stale and the slot is skipped.
WINDOW_MINUTES = 180
EARLY_MINUTES = 5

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
    """Return schedule entries with `delta_minutes` relative to `now`."""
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
    """Return the nearest future content-plan slot."""
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    candidates = [slot for slot in upcoming_slots(now_utc, 0, 8) if slot["delta_minutes"] <= 0]
    return max(candidates, key=lambda item: item["delta_minutes"]) if candidates else None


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


def _queued_item_for_slot(store: Optional[Dict[str, Any]], slot_key: str) -> Optional[Dict[str, Any]]:
    if not isinstance(store, dict):
        return None
    for item in store.get("items") or []:
        if not isinstance(item, dict):
            continue
        if item.get("slotKey") == slot_key and item.get("status") == "queued":
            return item
    return None


def _slot_result(
    chosen: Dict[str, Any],
    *,
    reason: str,
    now_msk: datetime,
    extra: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    result: Dict[str, Any] = {
        "should_run": True,
        **chosen,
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
) -> Dict[str, Any]:
    now_utc = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_msk = now_utc.astimezone(MSK)
    today_start = now_msk.replace(hour=0, minute=0, second=0, microsecond=0)

    slot = (slot or "auto").strip().lower()
    if slot in ("", "auto"):
        kind_filter = None
    elif slot in SLOT_ALIASES:
        kind_filter = slot
    elif slot in ("poll_interactive",):
        kind_filter = "poll"
    elif slot in ("weekly_digest",):
        kind_filter = "digest"
    else:
        kind_filter = None

    # Day offsets around today to handle midnight edges of the tolerance window.
    candidates: List[Dict[str, Any]] = []
    for offset in (-1, 0, 1):
        day = today_start + timedelta(days=offset)
        for entry in _slot_for_day(day, kind_filter):
            dt = datetime.fromisoformat(entry["scheduled_msk"])
            delta_min = (now_msk - dt).total_seconds() / 60.0
            entry = dict(entry)
            entry["delta_minutes"] = round(delta_min, 2)
            entry["handledReason"] = _handled_reason(state, entry["slot_key"])
            queued = _queued_item_for_slot(store, entry["slot_key"])
            entry["queueItemId"] = queued.get("id") if queued else None
            candidates.append(entry)

    if force:
        # Manual run: pick the nearest scheduled slot around now. Previously
        # handled slots are skipped unless allow_repeat explicitly asks for a
        # repost. This prevents accidental duplicates from manual dispatch.
        if not candidates:
            return {"should_run": False, "reason": "no_slot_today", "now_msk": now_msk.isoformat()}
        chosen = min(candidates, key=lambda c: abs(c["delta_minutes"]))
        if chosen.get("handledReason") and not allow_repeat:
            return {
                "should_run": False,
                **chosen,
                "reason": "slot_already_published" if "published" in str(chosen.get("handledReason")) else "slot_already_handled",
                "detail": chosen.get("handledReason"),
                "now_msk": now_msk.isoformat(),
                "final_schedule_control": True,
            }
        if chosen.get("queueItemId") and not allow_repeat:
            return {
                "should_run": False,
                **chosen,
                "reason": "slot_in_queue",
                "detail": f"Слот занят постом из очереди {chosen['queueItemId']}",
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
        c
        for c in candidates
        if -EARLY_MINUTES <= c["delta_minutes"] <= window_minutes
    ]
    if not in_window:
        upcoming = [c for c in candidates if c["delta_minutes"] < -EARLY_MINUTES]
        return {
            "should_run": False,
            "reason": "outside_schedule_window",
            "now_msk": now_msk.isoformat(),
            "upcoming": min(upcoming, key=lambda c: abs(c["delta_minutes"]), default=None),
        }

    pending = [c for c in in_window if not c.get("handledReason") and not c.get("queueItemId")]
    if not pending:
        # Return the most recent slot and a precise explanation for the panel.
        latest = max(in_window, key=lambda c: c["delta_minutes"])
        if latest.get("queueItemId"):
            return {
                "should_run": False,
                **latest,
                "reason": "slot_in_queue",
                "detail": f"Слот занят постом из очереди {latest['queueItemId']}",
                "now_msk": now_msk.isoformat(),
                "final_schedule_control": True,
            }
        return {
            "should_run": False,
            **latest,
            "reason": "slot_already_published",
            "detail": latest.get("handledReason"),
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
        }

    # Late runs may have several slots in the window; publish the most recent
    # pending one first and let later runs handle anything still relevant.
    chosen = max(pending, key=lambda c: c["delta_minutes"])
    return _slot_result(chosen, reason="schedule_window", now_msk=now_msk)


def write_github_output(path: str, result: Dict[str, Any]) -> None:
    if not path:
        return
    lines = [
        f"should_run={'true' if result.get('should_run') else 'false'}",
        f"rubric_hint={result.get('rubric') or 'auto'}",
        f"post_kind={result.get('kind') or 'skip'}",
        f"slot_label={result.get('label') or 'none'}",
        f"slot_msk={result.get('msk') or ''}",
        f"slot_key={result.get('slot_key') or ''}",
        f"scheduled_msk={result.get('scheduled_msk') or ''}",
        f"scheduled_label={result.get('scheduled_msk_label') or ''}",
        f"skip_reason={result.get('reason') or ''}",
    ]
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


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
    window = int(os.environ.get("FINAL_SLOT_WINDOW_MINUTES", args.window_minutes) or args.window_minutes)
    result = plan(
        now=now,
        slot=slot,
        force=force,
        state=state,
        store=store,
        allow_repeat=allow_repeat,
        window_minutes=window,
    )
    write_github_output(args.github_output, result)
    if args.output:
        Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    log.info(
        "Plan: should_run=%s kind=%s rubric=%s label=%s reason=%s",
        result.get("should_run"),
        result.get("kind"),
        result.get("rubric"),
        result.get("label"),
        result.get("reason"),
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
