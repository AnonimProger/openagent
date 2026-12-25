#!/usr/bin/env python3
"""Editorial scheduler for FinAl v2.

Maps GitHub Actions cron runs (UTC) to the Moscow-time content plan:
  Mon-Fri 08:45 MSK  main post (1 per weekday)
  Tue-Thu 13:00 MSK  second main post
  Mon/Fri 19:00 MSK  second main post
  Wed     19:00 MSK  native poll
  Sat     12:00 MSK  native poll
  Sun     19:00 MSK  weekly digest

Total: 10 main posts + 2 polls + 1 digest per week (target cadence 10-12 + 2 + 1).
The script tolerates delayed Actions schedules (window up to 100 minutes)
and emits GitHub Actions outputs (should_run, rubric_hint, post_kind, slot).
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

log = logging.getLogger("fintech.planner")

MSK = timezone(timedelta(hours=3))

# weekday (Mon=0) -> list of (MSK HH:MM, post_kind, rubric_hint, label)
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

WINDOW_MINUTES = 100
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
        if kind == "morning" and entry["msk"] != "08:45":
            continue
        if kind == "midday" and entry["msk"] != "13:00":
            continue
        if kind == "evening" and entry["kind"] != "main" or (kind == "evening" and entry["msk"] != "19:00"):
            if kind == "evening":
                continue
        if kind == "poll" and entry["kind"] != "poll":
            continue
        if kind == "digest" and entry["kind"] != "digest":
            continue
        slot_dt = _slot_dt(day_msk, entry["msk"])
        result.append(
            {
                **entry,
                "scheduled_msk": slot_dt.isoformat(),
                "scheduled_msk_label": f"{day_msk.strftime('%Y-%m-%d')} {entry['msk']} МСК",
            }
        )
    return result


def plan(now: Optional[datetime] = None, slot: str = "auto", force: bool = False) -> Dict[str, Any]:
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
            entry["delta_minutes"] = round(delta_min, 2)
            candidates.append(entry)

    if force:
        # Manual run: pick the nearest scheduled slot on the current MSK day
        # (or the closest around now), regardless of the time window.
        if not candidates:
            return {"should_run": False, "reason": "no_slot_today", "now_msk": now_msk.isoformat()}
        chosen = min(candidates, key=lambda c: abs(c["delta_minutes"]))
        return {
            "should_run": True,
            **chosen,
            "reason": "manual_force",
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
        }

    in_window = [c for c in candidates if -5.0 <= c["delta_minutes"] <= WINDOW_MINUTES]
    if in_window:
        # If several slots fall in a delayed window, take the most recent one
        # that has not been published yet; otherwise the closest to now.
        chosen = min(in_window, key=lambda c: abs(c["delta_minutes"]))
        return {
            "should_run": True,
            **chosen,
            "reason": "schedule_window",
            "now_msk": now_msk.isoformat(),
            "final_schedule_control": True,
        }
    return {
        "should_run": False,
        "reason": "outside_schedule_window",
        "now_msk": now_msk.isoformat(),
        "upcoming": min(
            [c for c in candidates if c["delta_minutes"] > WINDOW_MINUTES],
            key=lambda c: c["delta_minutes"],
            default=None,
        ),
    }


def write_github_output(path: str, result: Dict[str, Any]) -> None:
    if not path:
        return
    lines = [
        f"should_run={'true' if result.get('should_run') else 'false'}",
        f"rubric_hint={result.get('rubric') or 'auto'}",
        f"post_kind={result.get('kind') or 'skip'}",
        f"slot_label={result.get('label') or 'none'}",
        f"slot_msk={result.get('msk') or ''}",
    ]
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    parser = argparse.ArgumentParser(description="FinAl editorial slot planner")
    parser.add_argument("--now", default="", help="Override current UTC time (ISO)")
    parser.add_argument("--slot", default="auto", help="auto|morning|midday|evening|poll|digest")
    parser.add_argument("--force", action="store_true", help="Ignore time window (manual run)")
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
    result = plan(now=now, slot=slot, force=force)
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
