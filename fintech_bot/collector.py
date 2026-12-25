#!/usr/bin/env python3
"""Collect fresh FinTech / IT / market candidates from RSS, Google News and public Telegram channels."""

from __future__ import annotations

import argparse
import calendar
import copy
import difflib
import json
import logging
import os
import random
import re
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple
from urllib.parse import parse_qsl, quote_plus, urlencode, urlsplit, urlunsplit

import feedparser
import requests
from bs4 import BeautifulSoup

try:
    import clusterer
except ImportError:  # pragma: no cover - executed when imported as package
    from fintech_bot import clusterer  # type: ignore

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
HTTP_TIMEOUT = 12
MAX_PER_SOURCE = 6
MAX_CANDIDATES = 35
MAX_TEXT_CHARS = 500
MIN_TELEGRAM_TEXT = 60
TELEGRAM_MAX_PAGES = 3

AD_MARKERS = (
    "erid:",
    "#реклама",
    "реклама.",
    "партнёрский материал",
    "партнерский материал",
)

TRACKING_PARAMS = {"fbclid", "gclid", "yclid", "ref"}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("fintech.collector")


def build_session() -> requests.Session:
    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": USER_AGENT,
            "Accept": "application/rss+xml, application/xml, text/xml, text/html;q=0.9, */*;q=0.5",
            "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
        }
    )
    return session


def http_get(
    session: requests.Session,
    url: str,
    *,
    allow_redirects: bool = True,
    attempts: int = 3,
    pause_range: Tuple[float, float] = (0.8, 1.4),
) -> requests.Response:
    """GET with retries on transient errors and HTTP 429 rate limits."""
    last_exc: Optional[Exception] = None
    for attempt in range(attempts):
        try:
            response = session.get(url, timeout=HTTP_TIMEOUT, allow_redirects=allow_redirects)
            if response.status_code == 429 and attempt + 1 < attempts:
                retry_after = response.headers.get("Retry-After")
                try:
                    delay = float(retry_after) if retry_after else 0.0
                except (TypeError, ValueError):
                    delay = 0.0
                if delay <= 0:
                    delay = min(30.0, 4.0 * (attempt + 1)) + random.uniform(0.5, 1.5)
                log.warning("HTTP 429 for %s; sleeping %.1fs", url, delay)
                time.sleep(delay)
                continue
            if response.status_code in (429, 500, 502, 503, 504) and attempt + 1 < attempts:
                time.sleep(random.uniform(*pause_range) * (attempt + 1))
                continue
            response.raise_for_status()
            return response
        except (requests.ConnectionError, requests.Timeout) as exc:
            last_exc = exc
            if attempt + 1 < attempts:
                time.sleep(random.uniform(*pause_range))
                continue
            raise
    raise last_exc if last_exc else RuntimeError("request failed")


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
    netloc = parts.netloc.lower()
    if netloc.endswith(":80") or netloc.endswith(":443"):
        netloc = netloc.rsplit(":", 1)[0]
    return urlunsplit((parts.scheme.lower(), netloc, path, urlencode(filtered), ""))


def clean_html_text(raw: Any) -> str:
    if not raw:
        return ""
    if isinstance(raw, list):
        parts = []
        for item in raw:
            if isinstance(item, dict):
                parts.append(str(item.get("value") or ""))
            else:
                parts.append(str(item))
        raw = " ".join(parts)
    elif isinstance(raw, dict):
        raw = str(raw.get("value") or "")
    raw_text = str(raw)
    if "<" in raw_text or "&" in raw_text:
        soup = BeautifulSoup(raw_text, "html.parser")
        text = soup.get_text(" ", strip=True)
    else:
        text = raw_text
    return re.sub(r"\s+", " ", text).strip()


def truncate_text(text: str, limit: int = MAX_TEXT_CHARS) -> str:
    text = (text or "").strip()
    if len(text) <= limit:
        return text
    return text[: limit - 1].rstrip() + "…"


def parse_feed_datetime(entry: Any) -> Optional[datetime]:
    for key in ("published_parsed", "updated_parsed", "created_parsed"):
        parsed = entry.get(key)
        if parsed:
            try:
                return datetime.fromtimestamp(calendar.timegm(parsed), tz=timezone.utc)
            except (TypeError, ValueError, OverflowError):
                continue
    for key in ("published", "updated", "created"):
        raw = entry.get(key)
        if not raw:
            continue
        parsed = feedparser._parse_date(str(raw))  # type: ignore[attr-defined]
        if parsed:
            try:
                return datetime.fromtimestamp(calendar.timegm(parsed), tz=timezone.utc)
            except (TypeError, ValueError, OverflowError):
                continue
    return None


def xml_to_utc(text: str) -> Optional[datetime]:
    from email.utils import parsedate_to_datetime

    if not text:
        return None
    text = text.strip()
    try:
        dt = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def normalize_title(title: str) -> str:
    title = (title or "").lower()
    title = re.sub(r"[^\w\s]", " ", title, flags=re.UNICODE)
    title = re.sub(r"\s+", " ", title).strip()
    return title


def parse_rss_feed(
    session: requests.Session,
    feed_cfg: Dict[str, str],
    source_type: str,
    cutoff: datetime,
    seen_urls: set,
) -> Tuple[List[Dict[str, Any]], int]:
    """Return candidates and error count (0 or 1) for one feed."""
    url = feed_cfg.get("url", "")
    name = feed_cfg.get("name") or url
    errors = 0
    candidates: List[Dict[str, Any]] = []
    try:
        response = http_get(session, url)
        text = response.content.decode(response.encoding or "utf-8", errors="replace")
        parsed = feedparser.parse(text)
        entries = parsed.get("entries") or []
        if not entries and getattr(parsed, "bozo", False):
            log.warning("[%s] %s: invalid XML or empty feed", source_type, name)
            return [], 1
        for entry in entries:
            link = entry.get("link") or ""
            canonical = normalize_url(link)
            if not canonical:
                continue
            if canonical in seen_urls or normalize_url(canonical) in seen_urls:
                continue
            published = parse_feed_datetime(entry)
            if published and published < cutoff:
                continue
            if published and published > datetime.now(timezone.utc) + timedelta(hours=12):
                continue
            title = clean_html_text(entry.get("title") or "")
            summary = clean_html_text(
                entry.get("summary") or entry.get("description") or entry.get("content") or ""
            )
            if not title and not summary:
                continue
            if not title:
                title = truncate_text(summary, 100)
            candidates.append(
                {
                    "title": truncate_text(title, 220),
                    "url": link.strip(),
                    "canonical_url": canonical,
                    "summary": truncate_text(summary),
                    "source": name,
                    "source_id": f"{source_type}:{url}",
                    "source_type": source_type,
                    "topic": feed_cfg.get("topic", "market"),
                    "published_at": published.isoformat() if published else None,
                    "has_date": bool(published),
                }
            )
    except Exception as exc:  # noqa: BLE001 - one bad source must never stop collection
        errors += 1
        log.warning("[%s] %s: %s", source_type, name, type(exc).__name__)
    return candidates, errors


def build_google_news_url(query_cfg: Dict[str, str]) -> str:
    query = quote_plus(query_cfg.get("query", "").strip())
    hl = query_cfg.get("hl", "ru")
    gl = query_cfg.get("gl", "RU")
    ceid = query_cfg.get("ceid", "RU:ru")
    return f"https://news.google.com/rss/search?q={query}+when:2d&hl={hl}&gl={gl}&ceid={ceid}"


def clean_telegram_text(element: Any) -> str:
    for br in element.find_all("br"):
        br.replace_with("\n")
    raw = element.get_text("", strip=False)
    raw = raw.replace("\xa0", " ")
    lines = [line.rstrip() for line in raw.splitlines()]
    text = "\n".join(lines)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text


def is_ad_post(text: str) -> bool:
    lowered = text.lower()
    return any(marker in lowered for marker in AD_MARKERS)


def parse_telegram_channel(
    session: requests.Session,
    channel_cfg: Dict[str, str],
    old_last_id: int,
    cutoff: datetime,
    seen_urls: set,
) -> Tuple[List[Dict[str, Any]], int, int]:
    """Return candidates, width error count and max seen post_id for a channel."""
    username = str(channel_cfg.get("username", "")).strip().lstrip("@")
    if not username:
        return [], 1
    url = f"https://t.me/s/{username}"
    candidates: List[Dict[str, Any]] = []
    max_seen_id = old_last_id
    try:
        before_id: Optional[int] = None
        seen_blocks: set = set()
        for page in range(TELEGRAM_MAX_PAGES):
            page_url = url if before_id is None else f"{url}?before={before_id}"
            response = http_get(session, page_url, allow_redirects=False)
            if response.status_code in (301, 302, 303, 307, 308):
                log.info("[telegram] @%s: web preview redirected (HTTP %s), skip", username, response.status_code)
                return [], 1, max_seen_id
            soup = BeautifulSoup(response.text, "html.parser")
            blocks = soup.select(".tgme_widget_message_wrap")
            if not blocks and before_id is None:
                log.warning("[telegram] @%s: web preview unavailable or no posts", username)
                return [], 1, old_last_id
            if not blocks:
                break
            received_ids: List[int] = []
            new_on_page = 0
            reached_old = False
            for block in blocks:
                post_el = block.select_one("[data-post]")
                data_post = post_el.get("data-post", "") if post_el else ""
                if not data_post or "/" not in data_post:
                    continue
                try:
                    post_id = int(str(data_post).rsplit("/", 1)[-1])
                except ValueError:
                    continue
                received_ids.append(post_id)
                if post_id in seen_blocks:
                    continue
                seen_blocks.add(post_id)
                new_on_page += 1
                if post_id > max_seen_id:
                    max_seen_id = post_id
                if post_id <= old_last_id:
                    reached_old = True
                    continue
                text_el = block.select_one(".tgme_widget_message_text")
                if text_el is None:
                    continue
                text = clean_telegram_text(text_el)
                if len(text) < MIN_TELEGRAM_TEXT:
                    continue
                if is_ad_post(text):
                    continue
                published: Optional[datetime] = None
                time_el = block.select_one("time[datetime]")
                if time_el is not None:
                    published = xml_to_utc(time_el.get("datetime", ""))
                if published is not None and published < cutoff:
                    continue
                link = f"https://t.me/{username}/{post_id}"
                canonical = normalize_url(link)
                if canonical in seen_urls:
                    continue
                first_line = next((line.strip() for line in text.splitlines() if line.strip()), "")
                title = truncate_text(first_line or text, 120)
                candidates.append(
                    {
                        "title": truncate_text(title, 220),
                        "url": link,
                        "canonical_url": canonical,
                        "summary": truncate_text(text),
                        "source": f"@{username}",
                        "source_id": f"telegram:{username}",
                        "source_type": "telegram",
                        "topic": channel_cfg.get("topic", "it"),
                        "published_at": published.isoformat() if published else None,
                        "has_date": bool(published),
                    }
                )
            if reached_old or not received_ids:
                break
            next_before = min(received_ids)
            if next_before <= old_last_id or next_before == before_id:
                break
            before_id = next_before
            if page + 1 < TELEGRAM_MAX_PAGES:
                time.sleep(random.uniform(1.0, 2.0))
    except Exception as exc:  # noqa: BLE001
        log.warning("[telegram] @%s: %s", username, type(exc).__name__)
        if not candidates:
            return [], 1, max_seen_id
    return candidates, 0, max_seen_id


def dedupe_and_rank(
    candidates: List[Dict[str, Any]], threshold: float, max_per_source: int = MAX_PER_SOURCE
) -> List[Dict[str, Any]]:
    def sort_key(item: Dict[str, Any]) -> Tuple[int, str]:
        return (1 if item.get("has_date") else 0, item.get("published_at") or "")

    ordered = sorted(candidates, key=sort_key, reverse=True)
    accepted: List[Dict[str, Any]] = []
    seen_urls = set()
    seen_titles: List[str] = []
    per_source: Dict[str, int] = {}

    for item in ordered:
        canonical = item.get("canonical_url") or normalize_url(item.get("url", ""))
        if not canonical or canonical in seen_urls:
            continue
        norm_title = normalize_title(item.get("title", ""))
        if norm_title and len(norm_title) > 8:
            is_dup = False
            for existing in seen_titles:
                if difflib.SequenceMatcher(None, norm_title, existing).ratio() >= threshold:
                    is_dup = True
                    break
            if is_dup:
                continue
        source_id = item.get("source_id") or item.get("source") or "unknown"
        if per_source.get(source_id, 0) >= max_per_source:
            continue
        per_source[source_id] = per_source.get(source_id, 0) + 1
        seen_urls.add(canonical)
        if norm_title:
            seen_titles.append(norm_title)
        item = dict(item)
        item["summary"] = truncate_text(item.get("summary", ""))
        accepted.append(item)
        if len(accepted) >= MAX_CANDIDATES:
            break
    return accepted


def legacy_schedule_blocked() -> bool:
    """Protected fintech-autopost.yml still fires on its old cron (11:30/19:30 MSK).

    The new final-planner.yml sets FINAL_SCHEDULE_CONTROL=true; any other
    scheduled run is a legacy duplicate and exits without network/LLM work.
    """
    return (
        os.environ.get("GITHUB_EVENT_NAME", "") == "schedule"
        and os.environ.get("FINAL_SCHEDULE_CONTROL", "") != "true"
    )


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Collect FinAl post candidates")
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument(
        "--output", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json")
    )
    args = parser.parse_args()

    config_path = Path(args.config)
    state_path = Path(args.state)
    output_path = Path(args.output)

    if legacy_schedule_blocked():
        payload = {
            "collectedAt": datetime.now(timezone.utc).isoformat(),
            "candidates": [],
            "clusters": [],
            "maxSignalScore": 0,
            "signalGatePassed": False,
            "skip_reason": "legacy_schedule_disabled",
            "recentlyPublishedTopics": [],
            "lastRubric": None,
            "newTelegramLastIds": {},
            "stats": {"totalCandidates": 0, "clusters": 0, "maxSignalScore": 0, "signalGatePassed": False},
        }
        output_path.parent.mkdir(parents=True, exist_ok=True)
        with output_path.open("w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
        log.info("Legacy scheduled workflow detected; skipping collection (handled by final-planner.yml)")
        return 0

    with config_path.open("r", encoding="utf-8") as fh:
        config = json.load(fh)
    if state_path.exists():
        with state_path.open("r", encoding="utf-8") as fh:
            state = json.load(fh)
    else:
        state = {
            "seenUrls": [],
            "telegramLastIds": {},
            "publishedPosts": [],
            "lastRunAt": None,
            "lastPublishedAt": None,
        }

    lookback_hours = int(config.get("lookbackHours", 36))
    cutoff = datetime.now(timezone.utc) - timedelta(hours=lookback_hours)
    seen_urls = {normalize_url(u) for u in (state.get("seenUrls") or []) if u}
    telegram_last_ids = state.get("telegramLastIds") or {}
    sources = config.get("sources") or {}
    dedup_cfg = config.get("dedup") or {}
    threshold = float(dedup_cfg.get("titleSimilarityThreshold", 0.72))

    session = build_session()
    collected: List[Dict[str, Any]] = []

    rss_feeds = sources.get("rss") or []
    rss_errors = 0
    rss_ok = 0
    for feed in rss_feeds:
        feed_cfg = feed if isinstance(feed, dict) else {"url": str(feed)}
        items, err = parse_rss_feed(session, feed_cfg, "rss", cutoff, seen_urls)
        collected.extend(items)
        rss_errors += err
        if not err:
            rss_ok += 1

    google_queries = sources.get("googleNewsQueries") or []
    google_errors = 0
    google_ok = 0
    for query in google_queries:
        query_cfg = query if isinstance(query, dict) else {"query": str(query)}
        feed_cfg = dict(query_cfg)
        feed_cfg["url"] = build_google_news_url(query_cfg)
        feed_cfg["name"] = f"Google News: {query_cfg.get('query', '').strip()}"
        items, err = parse_rss_feed(session, feed_cfg, "google_news", cutoff, seen_urls)
        collected.extend(items)
        google_errors += err
        if not err:
            google_ok += 1

    telegram_channels = sources.get("telegramChannels") or []
    telegram_errors = 0
    telegram_ok = 0
    new_telegram_last_ids: Dict[str, int] = {}
    for index, channel in enumerate(telegram_channels):
        channel_cfg = channel if isinstance(channel, dict) else {"username": str(channel)}
        username = str(channel_cfg.get("username", "")).strip().lstrip("@")
        if not username:
            telegram_errors += 1
            continue
        if index > 0:
            time.sleep(random.uniform(1.5, 2.5))
        old_last = int(telegram_last_ids.get(username, 0) or 0)
        items, err, max_seen = parse_telegram_channel(
            session, channel_cfg, old_last, cutoff, seen_urls
        )
        collected.extend(items)
        telegram_errors += err
        if not err:
            telegram_ok += 1
        new_telegram_last_ids[username] = max(old_last, max_seen)

    candidates = dedupe_and_rank(collected, threshold)

    published_posts = state.get("publishedPosts") or []
    recent_topics = [
        {
            "topic_fingerprint": post.get("topic_fingerprint"),
            "headline": post.get("headline"),
            "rubric": post.get("rubric"),
            "date": post.get("date"),
        }
        for post in published_posts[-15:]
    ]
    last_rubric = published_posts[-1].get("rubric") if published_posts else None

    # Stage 1b: cross-source clustering + SignalScore gate (>= 50 to call LLM).
    clusters_payload: List[Dict[str, Any]] = []
    max_signal_score = 0
    signal_gate_passed = True  # fail-open: if clusterer breaks, legacy flow continues
    try:
        candidates, clusters, signal_gate_passed = clusterer.enrich_candidates(
            candidates, recent_topics, config
        )
        compact_clusters: List[Dict[str, Any]] = []
        for cluster in clusters[:10]:
            compact_items = []
            for item in cluster.get("items") or []:
                compact_items.append(
                    {
                        "title": item.get("title", ""),
                        "url": item.get("url", ""),
                        "canonical_url": item.get("canonical_url", ""),
                        "source": item.get("source", ""),
                        "source_type": item.get("source_type", ""),
                        "topic": item.get("topic", ""),
                        "published_at": item.get("published_at"),
                        "summary": truncate_text(str(item.get("summary", "")), 300),
                    }
                )
            compact_clusters.append(
                {
                    "cluster_id": cluster["cluster_id"],
                    "title": cluster["title"],
                    "summary": cluster["summary"],
                    "topic": cluster["topic"],
                    "entities": cluster["entities"],
                    "sources": cluster["sources"],
                    "source_count": cluster["source_count"],
                    "urls": cluster["urls"],
                    "published_at": cluster["published_at"],
                    "signal_score": cluster["signal_score"],
                    "signal": cluster["signal"],
                    "combined_text": cluster["combined_text"],
                    "items": compact_items,
                }
            )
        clusters_payload = compact_clusters
        max_signal_score = clusters[0]["signal_score"] if clusters else 0
    except Exception as exc:  # noqa: BLE001 - signal scoring must never kill collection
        log.warning("Clusterer failed (%s), continuing without SignalScore gate", type(exc).__name__)

    payload = {
        "collectedAt": datetime.now(timezone.utc).isoformat(),
        "candidates": candidates,
        "clusters": clusters_payload,
        "maxSignalScore": max_signal_score,
        "signalGatePassed": signal_gate_passed,
        "recentlyPublishedTopics": recent_topics,
        "lastRubric": last_rubric,
        "newTelegramLastIds": new_telegram_last_ids,
        "stats": {
            "rss": {
                "feedsTotal": len(rss_feeds),
                "feedsOk": rss_ok,
                "collected": sum(1 for item in collected if item["source_type"] == "rss"),
                "errors": rss_errors,
            },
            "google_news": {
                "feedsTotal": len(google_queries),
                "feedsOk": google_ok,
                "collected": sum(1 for item in collected if item["source_type"] == "google_news"),
                "errors": google_errors,
            },
            "telegram": {
                "channelsTotal": len(telegram_channels),
                "channelsOk": telegram_ok,
                "collected": sum(1 for item in collected if item["source_type"] == "telegram"),
                "errors": telegram_errors,
            },
            "totalCandidates": len(candidates),
            "clusters": len(clusters_payload),
            "maxSignalScore": max_signal_score,
            "signalGatePassed": signal_gate_passed,
        },
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)

    log.info(
        "Collected %d candidates (rss=%d, google=%d, telegram=%d, errors=%d)",
        len(candidates),
        payload["stats"]["rss"]["collected"],
        payload["stats"]["google_news"]["collected"],
        payload["stats"]["telegram"]["collected"],
        rss_errors + google_errors + telegram_errors,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
