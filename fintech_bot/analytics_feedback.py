#!/usr/bin/env python3
"""Weekly closed-loop rubric weight optimisation for FinAl.

Reads public Telegram web preview (t.me/s/StonksFinAl), computes ERR48/ERV
for posts older than the T+48h stabilisation window, matches them to
published rubrics from state.json, and nudges rubric weights in config.json
using a guarded EMA:

- cold start freeze: no adaptation until >= 5 posts per rubric;
- alpha = 0.25, weekly step capped at +/- 4 percentage points;
- exploration floor / cap bounds from config.analytics.bounds;
- weights always normalised to 100 after clamping.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import os
import re
import statistics
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import requests
from bs4 import BeautifulSoup

log = logging.getLogger("fintech.analytics")

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0 Safari/537.36 FinAlBot/2.0"
STABILIZATION_HOURS = 48
ALPHA = 0.25
MAX_STEP_PP = 4.0

DEFAULT_BOUNDS = {
    "market_fintech": (15.0, 40.0),
    "deep_signal": (15.0, 40.0),
    "it_hype": (12.0, 35.0),
    "light_irony": (8.0, 20.0),
}


def parse_views(raw: str) -> int:
    text = str(raw or "").strip().lower().replace("\xa0", "").replace(" ", "").replace(",", ".")
    if not text:
        return 0
    match = re.match(r"([\d.]+)\s*([kmbкмб]|тыс|млн)?", text)
    if not match:
        return 0
    try:
        value = float(match.group(1))
    except ValueError:
        return 0
    suffix = match.group(2) or ""
    if suffix in ("k", "к", "тыс"):
        value *= 1_000
    elif suffix in ("m", "м", "млн"):
        value *= 1_000_000
    elif suffix in ("b", "б"):
        value *= 1_000_000_000
    return int(round(value))


def parse_reactions_count(text: str) -> int:
    text = str(text or "").strip()
    if not text:
        return 0
    match = re.search(r"(\d[\d\s\u00a0.,]*)$", text)
    if match:
        return parse_views(match.group(1))
    return 1


def parse_telegram_preview(html: str) -> List[Dict[str, Any]]:
    soup = BeautifulSoup(html or "", "html.parser")
    posts: List[Dict[str, Any]] = []
    for block in soup.select(".tgme_widget_message_wrap"):
        post_el = block.select_one("[data-post]")
        data_post = str(post_el.get("data-post", "")) if post_el else ""
        if "/" not in data_post:
            continue
        try:
            post_id = int(data_post.rsplit("/", 1)[-1])
        except ValueError:
            continue
        time_el = block.select_one("time[datetime]")
        published: Optional[datetime] = None
        if time_el is not None:
            try:
                published = datetime.fromisoformat(str(time_el.get("datetime", "")).replace("Z", "+00:00"))
                if published.tzinfo is None:
                    published = published.replace(tzinfo=timezone.utc)
            except ValueError:
                published = None
        views_el = block.select_one(".tgme_widget_message_views")
        views = parse_views(views_el.get_text(" ", strip=True) if views_el else "")
        reactions = 0
        reaction_nodes = block.select(".tgme_widget_message_reactions .tgme_reaction")
        for node in reaction_nodes:
            title = node.get("title") or node.get("aria-label") or ""
            reactions += parse_reactions_count(node.get_text(" ", strip=True) or str(title))
        text_el = block.select_one(".tgme_widget_message_text")
        text = text_el.get_text(" ", strip=True) if text_el else ""
        posts.append(
            {
                "post_id": post_id,
                "url": f"https://t.me/{data_post}",
                "published_at": published.isoformat() if published else None,
                "published_ts": published.timestamp() if published else 0.0,
                "views": views,
                "reactions": reactions,
                "text": text,
            }
        )
    return posts


def fetch_preview(session: requests.Session, channel: str = "StonksFinAl") -> List[Dict[str, Any]]:
    response = session.get(f"https://t.me/s/{channel}", timeout=20)
    response.raise_for_status()
    return parse_telegram_preview(response.text)


def fetch_subscribers(token: str, channel: str) -> Optional[int]:
    if not token:
        return None
    try:
        response = requests.get(
            f"https://api.telegram.org/bot{token}/getChatMemberCount",
            params={"chat_id": f"@{channel}"},
            timeout=15,
        )
        payload = response.json()
        if payload.get("ok"):
            return int(payload.get("result"))
    except Exception as exc:  # noqa: BLE001
        log.warning("getChatMemberCount failed: %s", type(exc).__name__)
    return None


def match_rubric(post_ts: float, state_posts: Sequence[Dict[str, Any]], window_hours: float = 6.0) -> Optional[Dict[str, Any]]:
    best: Optional[Dict[str, Any]] = None
    best_delta = window_hours * 3600
    for item in state_posts:
        raw = item.get("date")
        if not raw:
            continue
        try:
            dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            delta = abs(dt.timestamp() - post_ts)
        except ValueError:
            continue
        if delta <= best_delta:
            best_delta = delta
            best = item
    return best


def compute_post_metrics(
    preview_posts: Sequence[Dict[str, Any]],
    state_posts: Sequence[Dict[str, Any]],
    subscribers: int,
    kv_metrics: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    now = now or datetime.now(timezone.utc)
    cutoff_ts = (now - timedelta(hours=STABILIZATION_HOURS)).timestamp()
    oldest_ts = (now - timedelta(days=30)).timestamp()
    kv_metrics = kv_metrics or {}
    rows: List[Dict[str, Any]] = []
    for post in preview_posts:
        ts = float(post.get("published_ts") or 0)
        if ts <= 0 or ts > cutoff_ts or ts < oldest_ts:
            continue
        views = int(post.get("views") or 0)
        if views <= 0:
            continue
        matched = match_rubric(ts, state_posts)
        rubric = (matched or {}).get("rubric") or "unknown"
        reactions = int(post.get("reactions") or 0)
        err = views / subscribers if subscribers else 0.0
        erv = reactions / views if views else 0.0
        delta_subs = 0.0
        kv = kv_metrics.get(str(post.get("post_id"))) or {}
        if subscribers and kv:
            try:
                delta_subs = (float(kv.get("joined", 0)) - float(kv.get("left", 0))) / subscribers
            except (TypeError, ValueError):
                delta_subs = 0.0
        rows.append(
            {
                "post_id": post.get("post_id"),
                "url": post.get("url"),
                "published_at": post.get("published_at"),
                "rubric": rubric,
                "views": views,
                "reactions": reactions,
                "err": err,
                "erv": erv,
                "delta_subs_norm": delta_subs,
            }
        )
    return rows


def compute_r_index(rows: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    if not rows:
        return []
    err_med = statistics.median([r["err"] for r in rows]) or 1e-9
    erv_med = statistics.median([r["erv"] for r in rows]) or 1e-9
    ds_med = statistics.median([abs(r["delta_subs_norm"]) for r in rows]) or 1.0
    for row in rows:
        row["R"] = (
            0.50 * (row["err"] / err_med)
            + 0.35 * (row["erv"] / erv_med)
            + 0.15 * (row["delta_subs_norm"] / ds_med)
        )
    return list(rows)


def rubric_statistics(rows: Sequence[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        grouped.setdefault(str(row.get("rubric") or "unknown"), []).append(row)
    stats: Dict[str, Dict[str, Any]] = {}
    for rubric, items in grouped.items():
        stats[rubric] = {
            "count": len(items),
            "mean_R": statistics.mean([float(i.get("R") or 0) for i in items]),
            "median_R": statistics.median([float(i.get("R") or 0) for i in items]),
            "mean_ERR": statistics.mean([float(i.get("err") or 0) for i in items]),
            "mean_ERV": statistics.mean([float(i.get("erv") or 0) for i in items]),
        }
    return stats


def clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


def normalise_weights(
    weights: Dict[str, float],
    bounds: Dict[str, Tuple[float, float]],
    target_total: float = 100.0,
) -> Dict[str, float]:
    # iterative projection preserving bounds and sum=target_total
    result = dict(weights)
    for _ in range(30):
        total = sum(result.values())
        if total <= 0:
            result = {k: target_total / len(result) for k in result}
            total = target_total
        diff = target_total - total
        adjustable = [
            k for k in result
            if (diff > 0 and result[k] < bounds.get(k, (0, 100))[1] - 1e-9)
            or (diff < 0 and result[k] > bounds.get(k, (0, 100))[0] + 1e-9)
        ]
        if not adjustable or abs(diff) < 1e-6:
            break
        share = diff / len(adjustable)
        for key in adjustable:
            low, high = bounds.get(key, (0.0, 100.0))
            result[key] = clamp(result[key] + share, low, high)
    for key, (low, high) in bounds.items():
        if key in result:
            result[key] = clamp(result[key], low, high)
    return {k: round(v, 2) for k, v in result.items()}


def project_weights(
    proposed: Dict[str, float],
    current: Dict[str, float],
    bounds: Dict[str, Tuple[float, float]],
    max_step: float,
    target_total: float,
) -> Dict[str, float]:
    """Project weights onto bounds, +/-max_step window and exact sum target."""
    result = dict(proposed)
    lows: Dict[str, float] = {}
    highs: Dict[str, float] = {}
    for key, cur_value in current.items():
        low, high = bounds.get(key, (0.0, 100.0))
        lows[key] = clamp(max(low, cur_value - max_step), 0.0, 100.0)
        highs[key] = clamp(min(high, cur_value + max_step), 0.0, 100.0)
        if lows[key] > highs[key]:
            lows[key] = highs[key] = clamp(cur_value, low, high)
        result[key] = clamp(result.get(key, cur_value), lows[key], highs[key])
    for _ in range(100):
        diff = target_total - sum(result.values())
        if abs(diff) < 1e-6:
            break
        adjustable = [
            k for k in result
            if (diff > 0 and result[k] < highs[k] - 1e-9)
            or (diff < 0 and result[k] > lows[k] + 1e-9)
        ]
        if not adjustable:
            break
        share = diff / len(adjustable)
        for key in adjustable:
            result[key] = clamp(result[key] + share, lows[key], highs[key])
    return {k: round(v, 2) for k, v in result.items()}


def update_weights(
    config: Dict[str, Any],
    stats: Dict[str, Dict[str, Any]],
    alpha: float = ALPHA,
    max_step_pp: float = MAX_STEP_PP,
) -> Tuple[Dict[str, float], Dict[str, float], Dict[str, Any]]:
    analytics_cfg = config.get("analytics") or {}
    min_posts = int(analytics_cfg.get("minPostsPerRubric", 5))
    alpha = float(analytics_cfg.get("alpha", alpha))
    max_step = float(analytics_cfg.get("maxStepPp", max_step_pp))
    raw_bounds = analytics_cfg.get("bounds") or {}
    bounds = {
        r["id"]: tuple(raw_bounds.get(r["id"], DEFAULT_BOUNDS.get(r["id"], (5.0, 50.0))))
        for r in config.get("rubrics", [])
    }
    current = {r["id"]: float(r.get("weight", 0)) for r in config.get("rubrics", [])}
    eligible = {k: v for k, v in stats.items() if k in current and int(v.get("count", 0)) >= min_posts}
    diagnostics: Dict[str, Any] = {
        "minPostsPerRubric": min_posts,
        "alpha": alpha,
        "maxStepPp": max_step,
        "bounds": {k: list(v) for k, v in bounds.items()},
        "eligibleRubrics": sorted(eligible.keys()),
        "coldStartFrozen": not eligible,
        "rubricStats": stats,
    }
    if not eligible:
        diagnostics["changed"] = False
        return current, dict(current), diagnostics

    total_current = sum(current.values()) or 100.0
    scores = {k: max(float(v.get("mean_R", 0)), 0.05) for k, v in eligible.items()}
    score_total = sum(scores.values()) or 1.0
    target = {k: total_current * scores[k] / score_total for k in scores}
    proposed = dict(current)
    for rubric, weight in current.items():
        if rubric not in target:
            continue  # not enough data: keep weight frozen
        desired = weight + alpha * (target[rubric] - weight)
        proposed[rubric] = weight + clamp(desired - weight, -max_step, max_step)
    normalised = project_weights(proposed, current, bounds, max_step, total_current)
    diagnostics["targetShares"] = {k: round(v, 2) for k, v in target.items()}
    diagnostics["before"] = dict(current)
    diagnostics["after"] = normalised
    diagnostics["changed"] = any(abs(normalised[k] - current.get(k, 0)) > 0.005 for k in normalised)
    return current, normalised, diagnostics


def atomic_write_json(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Weekly FinAl analytics feedback")
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--channel", default="StonksFinAl")
    parser.add_argument("--subscribers", type=int, default=0)
    parser.add_argument("--kv-metrics", default="", help="JSON file with per-post invite tracking metrics")
    parser.add_argument("--report", default=str(script_dir / "analytics_report.json"))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    config = json.loads(Path(args.config).read_text(encoding="utf-8")) if Path(args.config).exists() else {}
    state = json.loads(Path(args.state).read_text(encoding="utf-8")) if Path(args.state).exists() else {}
    subscribers = args.subscribers or int(os.environ.get("SUBSCRIBERS_COUNT", "0") or 0)
    if not subscribers:
        subscribers = fetch_subscribers(os.environ.get("TG_BOT_TOKEN", ""), args.channel) or 0
    kv_metrics: Dict[str, Any] = {}
    if args.kv_metrics and Path(args.kv_metrics).exists():
        try:
            kv_metrics = json.loads(Path(args.kv_metrics).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            kv_metrics = {}

    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT})
    try:
        preview_posts = fetch_preview(session, args.channel)
    except Exception as exc:  # noqa: BLE001
        log.error("Failed to fetch t.me/s/%s: %s", args.channel, type(exc).__name__)
        return 1
    state_posts = state.get("publishedPosts") or []
    rows = compute_post_metrics(preview_posts, state_posts, subscribers, kv_metrics)
    compute_r_index(rows)
    stats = rubric_statistics(rows)
    current, new_weights, diagnostics = update_weights(config, stats)

    report = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "channel": args.channel,
        "subscribers": subscribers,
        "stabilizationHours": STABILIZATION_HOURS,
        "eligiblePosts": len(rows),
        "posts": rows,
        "diagnostics": diagnostics,
        "weightsBefore": current,
        "weightsAfter": new_weights,
        "applied": False,
    }
    if not args.dry_run and diagnostics.get("changed"):
        for rubric in config.get("rubrics", []):
            if rubric.get("id") in new_weights:
                rubric["weight"] = new_weights[rubric["id"]]
        config.setdefault("analytics", {})["lastUpdatedAt"] = report["generatedAt"]
        atomic_write_json(Path(args.config), config)
        report["applied"] = True
        log.info("Updated rubric weights: %s", new_weights)
    else:
        log.info("Weights unchanged (dry_run=%s, changed=%s)", args.dry_run, diagnostics.get("changed"))
    atomic_write_json(Path(args.report), report)
    log.info("Analytics report saved to %s", args.report)
    return 0


if __name__ == "__main__":
    sys.exit(main())
