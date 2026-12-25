#!/usr/bin/env python3
"""Control plane for the FinAl web panel and Telegram callbacks.

Actions are triggered by Cloudflare Worker `repository_dispatch` events or by
workflow_dispatch. The CLI keeps `panel_store.json`, `state.json` and the
public `final_panel.json` snapshot in sync and performs heavy operations
(LLM generation, cover/video rendering, Telegram publishing).
"""

from __future__ import annotations

import argparse
import base64
import copy
import html
import json
import logging
import mimetypes
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    import panel_store
    import planner
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import panel_store, planner, state_store  # type: ignore

log = logging.getLogger("fintech.control")

ROOT = Path(__file__).resolve().parent.parent
BOT_DIR = Path(__file__).resolve().parent
MSK = timezone(timedelta(hours=3))

LLM_ACTIONS = {
    "generate_proposals",
    "generate_proposal",
    "ai_edit",
    "regenerate_text",
}
MEDIA_ACTIONS = {
    "publish_item",
    "regenerate_cover",
    "regenerate_video",
    "create_manual_publish",
}
ALLOWED_ACTIONS = {
    "generate_proposals",
    "generate_proposal",
    "create_manual",
    "edit_item",
    "ai_edit",
    "regenerate_text",
    "regenerate_cover",
    "regenerate_video",
    "queue_item",
    "unqueue_item",
    "remove_item",
    "skip_item",
    "publish_item",
    "refresh",
}


class ControlError(RuntimeError):
    """User-facing error that should be reported back to the panel."""


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def parse_iso(value: Any) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def load_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return copy.deepcopy(default)


def sanitize_id(value: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "")).strip("-")
    return cleaned[:80] or "item"


def rubric_label(config: Dict[str, Any], rubric: str) -> str:
    for entry in config.get("rubrics") or []:
        if entry.get("id") == rubric:
            return str(entry.get("label") or rubric)
    extra = (config.get("contentPlan") or {}).get("extraRubrics") or []
    for entry in extra:
        if entry.get("id") == rubric:
            return str(entry.get("label") or rubric)
    return {
        "poll_interactive": "ОПРОС",
        "weekly_digest": "ДАЙДЖЕСТ",
    }.get(rubric, rubric)


def plain_text_to_telegram_html(text: str) -> str:
    value = str(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not value:
        return ""
    escaped = html.escape(value, quote=False)
    # Preserve paragraphs while staying within Telegram's simple HTML subset.
    blocks = [block.strip() for block in re.split(r"\n{2,}", escaped) if block.strip()]
    return "\n\n".join(blocks)


def guess_visual_format(post: Dict[str, Any]) -> str:
    fmt = str(post.get("visual_format") or "").strip()
    if fmt:
        return fmt
    rubric = str(post.get("rubric") or "")
    if rubric == "poll_interactive" or post.get("poll"):
        return "poll"
    if rubric in ("light_irony", "weekly_digest"):
        return "plain_text"
    return "kpi_card"


def normalize_post(post: Dict[str, Any], item: Dict[str, Any]) -> Dict[str, Any]:
    post = dict(post or {})
    post["should_post"] = True
    post.setdefault("post_html", "")
    post.setdefault("source_urls", [])
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    cover = dict(cover)
    cover.setdefault("headline", item.get("headline") or "FinAl")
    post["cover"] = cover
    post["visual_format"] = guess_visual_format(post)
    post.setdefault("topic_fingerprint", cover.get("headline") or item.get("headline") or "FinAl")
    return post


# ---------------------------------------------------------------------------
# Subprocess helpers
# ---------------------------------------------------------------------------


def _run(cmd: List[str], timeout: int = 300, env: Optional[Dict[str, str]] = None) -> subprocess.CompletedProcess:
    merged = os.environ.copy()
    merged["FINAL_SCHEDULE_CONTROL"] = "true"
    if env:
        merged.update({k: str(v) for k, v in env.items() if v is not None})
    log.info("Running: %s", " ".join(cmd[:4]) + (" ..." if len(cmd) > 4 else ""))
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=merged,
        cwd=str(ROOT),
    )


def collect_candidates(config_path: Path, state_path: Path, output: Path) -> Dict[str, Any]:
    result = _run(
        [
            sys.executable,
            str(BOT_DIR / "collector.py"),
            "--config",
            str(config_path),
            "--state",
            str(state_path),
            "--output",
            str(output),
        ],
        timeout=360,
    )
    if result.returncode != 0:
        raise ControlError(
            "Сбор источников завершился ошибкой: "
            + (result.stderr or result.stdout or "").strip()[-400:]
        )
    payload = load_json(output, {})
    if not isinstance(payload, dict) or not payload.get("candidates"):
        raise ControlError("Сбор источников не нашёл кандидатов для поста")
    return payload


def generate_post_file(
    candidates_path: Path,
    output: Path,
    *,
    config_path: Path,
    state_path: Path,
    rubric_hint: str = "auto",
    model: str = "",
    slot_kind: str = "main",
) -> Dict[str, Any]:
    cmd = [
        sys.executable,
        str(BOT_DIR / "generate_post.py"),
        "--candidates",
        str(candidates_path),
        "--output",
        str(output),
        "--config",
        str(config_path),
        "--state",
        str(state_path),
        "--rubric-hint",
        rubric_hint or "auto",
        "--standalone",
    ]
    if model:
        cmd.extend(["--model", model])
    result = _run(cmd, timeout=600, env={"FINAL_SLOT_KIND": slot_kind})
    post = load_json(output, {})
    if result.returncode != 0 or not isinstance(post, dict) or not post:
        detail = (result.stderr or result.stdout or "").strip()[-400:]
        raise ControlError(f"Нейросеть не смогла сгенерировать пост: {detail or 'нет ответа'}")
    if not post.get("should_post", False):
        reason = post.get("skip_reason") or "генерация отклонена"
        raise ControlError(f"Пост не сгенерирован: {reason}")
    if not str(post.get("post_html") or "").strip():
        raise ControlError("Нейросеть вернула пост без текста")
    return post


# ---------------------------------------------------------------------------
# Slots & queue helpers
# ---------------------------------------------------------------------------


def slot_descriptor_from_slot(slot: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "slotKey": slot.get("slot_key") or slot.get("slotKey"),
        "label": slot.get("label") or slot.get("slotKey"),
        "kind": slot.get("kind") or "main",
        "rubric": slot.get("rubric"),
        "scheduledFor": slot.get("scheduled_msk") or slot.get("scheduledFor"),
        "scheduledLabel": slot.get("scheduled_msk_label")
        or slot.get("scheduledLabel")
        or slot.get("msk")
        or "",
    }


def descriptor_from_item(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    slot_key = item.get("slotKey")
    if not slot_key:
        return None
    return {
        "slotKey": slot_key,
        "label": item.get("slotLabel") or slot_key,
        "kind": item.get("slotKind") or panel_store.derive_slot_kind(item) or "main",
        "rubric": item.get("slotRubric") or item.get("rubric"),
        "scheduledFor": item.get("scheduledFor"),
        "scheduledLabel": item.get("scheduledLabel") or item.get("slotLabel") or slot_key,
    }


def _queued_slot_keys(store: Dict[str, Any], exclude_id: Optional[str] = None) -> Dict[str, str]:
    result: Dict[str, str] = {}
    for entry in store.get("items") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("id") == exclude_id:
            continue
        if entry.get("status") == "queued" and entry.get("slotKey"):
            result[str(entry["slotKey"])] = str(entry.get("id") or "")
    return result


def assign_slot(
    state: Dict[str, Any],
    store: Dict[str, Any],
    item: Dict[str, Any],
    slot_key: Optional[str] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    slots = planner.upcoming_slots(now_dt, days_back=1, days_forward=10)
    by_key = {s["slot_key"]: s for s in slots}
    occupied = _queued_slot_keys(store, exclude_id=item.get("id"))
    if slot_key:
        chosen = by_key.get(slot_key)
        if not chosen:
            raise ControlError(f"Слот {slot_key} не найден в контент-плане")
        if state_store.is_slot_handled(state, slot_key):
            raise ControlError(f"Слот {slot_key} уже обработан")
        if slot_key in occupied:
            raise ControlError(f"Слот {slot_key} уже занят другим постом очереди")
        return chosen
    # `delta_minutes` is negative for future slots and positive after the slot.
    wanted_kind = panel_store.derive_slot_kind(item)
    delta_ok = [
        s
        for s in slots
        if s["delta_minutes"] <= 0
        and not state_store.is_slot_handled(state, s["slot_key"])
        and s["slot_key"] not in occupied
    ]
    if not delta_ok:
        # No future slot in 10 days (should not happen) — fall back to a slot
        # that is still inside the publication window.
        delta_ok = [
            s
            for s in slots
            if -planner.EARLY_MINUTES <= s["delta_minutes"] <= planner.WINDOW_MINUTES
            and not state_store.is_slot_handled(state, s["slot_key"])
            and s["slot_key"] not in occupied
        ]
    if wanted_kind in ("poll", "digest"):
        matching = [s for s in delta_ok if s["kind"] == wanted_kind]
        if not matching:
            raise ControlError(
                "В расписании нет свободного слота для "
                + ("опроса" if wanted_kind == "poll" else "дайджеста")
            )
        return min(matching, key=lambda s: abs(s["delta_minutes"]))
    main_slots = [s for s in delta_ok if s["kind"] in ("main", "poll", "digest")]
    if not main_slots:
        raise ControlError("В расписании нет свободных слотов")
    # Prefer main slots; otherwise the nearest free slot of any kind.
    preferred = [s for s in main_slots if s["kind"] == "main"] or main_slots
    preferred.sort(key=lambda s: abs(s["delta_minutes"]))
    return preferred[0]


def apply_slot_to_item(item: Dict[str, Any], slot: Dict[str, Any]) -> None:
    descriptor = slot_descriptor_from_slot(slot)
    item["slotKey"] = descriptor["slotKey"]
    item["slotLabel"] = descriptor["label"]
    item["slotKind"] = descriptor["kind"]
    item["slotRubric"] = descriptor["rubric"]
    item["scheduledFor"] = descriptor["scheduledFor"]
    item["scheduledLabel"] = descriptor["scheduledLabel"]
    # Keep queued posts relevant until shortly after their slot.
    slot_dt = parse_iso(descriptor["scheduledFor"])
    if slot_dt:
        item["expiresAt"] = iso(slot_dt + timedelta(hours=6))


# ---------------------------------------------------------------------------
# Media helpers
# ---------------------------------------------------------------------------


def _media_relative_path(path: Path, media_dir: Path) -> str:
    try:
        return path.resolve().relative_to(ROOT.resolve()).as_posix()
    except ValueError:
        return str(path)


def save_panel_media(
    media: Dict[str, Any],
    item_id: str,
    media_dir: Path,
) -> Dict[str, Any]:
    """Persist inline base64 uploads from the panel into fintech_bot/panel_media."""
    if not isinstance(media, dict):
        return {}
    result = dict(media)
    data = result.pop("data_base64", None)
    data_url = result.pop("data_url", None)
    if not data and isinstance(data_url, str) and data_url.startswith("data:"):
        match = re.match(r"^data:([^;,]+)?(;base64)?,(.*)$", data_url, re.S)
        if match and match.group(2):
            mime = match.group(1) or "application/octet-stream"
            result.setdefault("mime", mime)
            data = match.group(3)
    if not data:
        if result.get("ref"):
            result.setdefault("type", "video" if "video" in str(result.get("mime") or "") else "image")
        return result
    mime = str(result.get("mime") or "application/octet-stream")
    ext = mimetypes.guess_extension(mime) or ".bin"
    if mime == "image/jpeg":
        ext = ".jpg"
    elif mime == "video/mp4":
        ext = ".mp4"
    elif mime == "image/png":
        ext = ".png"
    media_dir.mkdir(parents=True, exist_ok=True)
    path = media_dir / f"{sanitize_id(item_id)}-{int(time.time())}{ext}"
    try:
        raw = base64.b64decode(data)
    except Exception as exc:  # noqa: BLE001
        raise ControlError(f"Не удалось декодировать медиа: {type(exc).__name__}") from exc
    if len(raw) > 25 * 1024 * 1024:
        raise ControlError("Медиа больше 25 МБ")
    path.write_bytes(raw)
    result["ref"] = _media_relative_path(path, media_dir)
    result["type"] = "video" if mime.startswith("video/") or result.get("type") == "video" else "image"
    result["mime"] = mime
    result["source"] = "upload"
    result["uploadedAt"] = iso(now_utc())
    return result


def _download_media(ref: str, media_dir: Path, item_id: str) -> Path:
    if ref.startswith(("http://", "https://")):
        import requests

        response = requests.get(ref, timeout=60)
        if response.status_code != 200:
            raise ControlError(f"Не удалось скачать медиа (HTTP {response.status_code})")
        ext = Path(ref.split("?")[0]).suffix or ".bin"
        media_dir.mkdir(parents=True, exist_ok=True)
        path = media_dir / f".download-{sanitize_id(item_id)}-{int(time.time())}{ext}"
        path.write_bytes(response.content)
        return path
    candidate = Path(ref)
    if not candidate.is_absolute():
        candidate = ROOT / ref
    if not candidate.is_file():
        raise ControlError(f"Файл медиа не найден: {ref}")
    return candidate


def _cleanup_previous_media(item: Dict[str, Any], media_dir: Path) -> None:
    media = item.get("media") if isinstance(item.get("media"), dict) else {}
    ref = str(media.get("ref") or "")
    if media.get("source") != "ai" or not ref or ref.startswith(("http://", "https://")):
        return
    path = Path(ref)
    if not path.is_absolute():
        path = ROOT / ref
    try:
        if path.is_file() and str(path.resolve()).startswith(str(media_dir.resolve())):
            path.unlink(missing_ok=True)
    except OSError:
        pass


def _build_chart_from_kpis(cover: Dict[str, Any]) -> bool:
    chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
    if chart.get("enabled") and len(chart.get("values") or []) >= 3:
        return True
    kpis = cover.get("kpis") if isinstance(cover.get("kpis"), list) else []
    labels: List[str] = []
    values: List[float] = []
    for kpi in kpis:
        if not isinstance(kpi, dict):
            continue
        raw = str(kpi.get("value") or "").strip()
        match = re.search(r"[-+]?\d+(?:[.,]\d+)?", raw.replace(" ", ""))
        if not match:
            continue
        try:
            number = float(match.group(0).replace(",", "."))
        except ValueError:
            continue
        if re.search(r"[Bb]\b", raw):
            number *= 1_000_000_000
        elif re.search(r"[Mm]\b", raw):
            number *= 1_000_000
        elif re.search(r"[Kk]\b", raw):
            number *= 1_000
        labels.append(str(kpi.get("label") or f"#{len(labels) + 1}")[:18])
        values.append(number)
    if len(values) < 2:
        return False
    cover["chart"] = {
        "enabled": True,
        "title": str(chart.get("title") or "Динамика показателей"),
        "labels": labels,
        "values": values,
    }
    return True


def render_cover_media(
    item: Dict[str, Any],
    config: Dict[str, Any],
    media_dir: Path,
    *,
    force_format: Optional[str] = None,
    image_prompt: str = "",
    update_item: bool = True,
) -> Dict[str, Any]:
    """Render PNG/MP4 cover for an item and persist it in panel_media."""
    post = copy.deepcopy(item.get("post") or {})
    post["should_post"] = True
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    cover = dict(cover)
    headline = str(cover.get("headline") or item.get("headline") or post.get("topic_fingerprint") or "FinAl")
    cover["headline"] = headline
    if image_prompt:
        cover["image_prompt_en"] = image_prompt
        config = copy.deepcopy(config)
        config["coverMode"] = "ai_photo"
    post["cover"] = cover
    visual_format = force_format or guess_visual_format(post)
    if visual_format == "video_chart":
        if not _build_chart_from_kpis(cover):
            series = post.get("market_series")
            if not (isinstance(series, dict) and len(series.get("values") or []) >= 3):
                raise ControlError(
                    "Для видео-графика не хватает числовых данных. Добавьте KPI/график или загрузите своё видео."
                )
    post["visual_format"] = visual_format

    stamp = int(time.time())
    _cleanup_previous_media(item, media_dir)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        post_path = tmp_dir / "post.json"
        config_path = tmp_dir / "config.json"
        post_path.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
        config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
        media_dir.mkdir(parents=True, exist_ok=True)
        base_name = f"{sanitize_id(str(item.get('id') or 'item'))}-{stamp}"
        output_png = media_dir / f"{base_name}.png"
        result = _run(
            [
                sys.executable,
                str(BOT_DIR / "cover_generator.py"),
                "--post",
                str(post_path),
                "--config",
                str(config_path),
                "--output",
                str(output_png),
            ],
            timeout=240,
        )
        if result.returncode != 0:
            detail = (result.stderr or result.stdout or "").strip()[-400:]
            raise ControlError(f"Генерация обложки завершилась ошибкой: {detail}")
        mp4 = output_png.with_suffix(".mp4")
        png = output_png if output_png.is_file() else (media_dir / f"{base_name}.png")
        if mp4.is_file() and mp4.stat().st_size > 0:
            media = {
                "type": "video",
                "ref": _media_relative_path(mp4, media_dir),
                "mime": "video/mp4",
                "source": "ai",
                "generatedAt": iso(now_utc()),
            }
            if update_item:
                item["media"] = media
                item["visualFormat"] = "video_chart"
            return media
        if png.is_file() and png.stat().st_size > 0:
            if force_format == "video_chart":
                try:
                    png.unlink(missing_ok=True)
                except OSError:
                    pass
                raise ControlError("ffmpeg недоступен: не удалось собрать видео-график")
            media = {
                "type": "image",
                "ref": _media_relative_path(png, media_dir),
                "mime": "image/png",
                "source": "ai",
                "generatedAt": iso(now_utc()),
            }
            if update_item:
                item["media"] = media
                item["visualFormat"] = visual_format if visual_format != "video_chart" else "kpi_card"
            return media
        raise ControlError("cover_generator не создал файл обложки")


# ---------------------------------------------------------------------------
# Publishing via publisher.py
# ---------------------------------------------------------------------------


def publish_item_via_publisher(
    item: Dict[str, Any],
    item_id: str,
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    target: str = "main",
    reason: str = "",
    force_media: bool = True,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    post = normalize_post(item.get("post") or {}, item)
    visual = guess_visual_format(post)
    slot = descriptor_from_item(item)
    item_target = target if target in ("main", "test") else "main"

    local_media: Optional[Path] = None
    media_type: Optional[str] = None
    media = item.get("media") if isinstance(item.get("media"), dict) else {}
    ref = str(media.get("ref") or "")
    if ref and not ref.startswith("worker-preview:"):
        local_media = _download_media(ref, media_dir, item_id)
        media_type = "video" if media.get("type") == "video" or str(media.get("mime") or "").startswith("video/") else "image"

    cover_path: Optional[Path] = None
    if visual not in ("plain_text", "poll"):
        if local_media is not None and media_type in ("image", "video") and force_media:
            cover_path = local_media
        else:
            media = render_cover_media(
                item,
                config,
                media_dir,
                force_format=visual,
                update_item=True,
            )
            if media.get("type") == "video":
                local_media = _download_media(str(media.get("ref")), media_dir, item_id)
                media_type = "video"
                cover_path = local_media
            else:
                local_media = _download_media(str(media.get("ref")), media_dir, item_id)
                media_type = "image"
                cover_path = local_media
    if cover_path is None:
        cover_path = media_dir / f".no-cover-{sanitize_id(item_id)}.png"
    if local_media is not None and cover_path is None:
        cover_path = local_media

    if slot is None:
        slot = {
            "slotKey": f"manual:{item_id}",
            "label": "Ручная публикация" if item.get("origin") == "manual" else "Пост из панели",
            "kind": panel_store.derive_slot_kind(item) or "main",
            "rubric": item.get("rubric") or post.get("rubric"),
            "scheduledFor": None,
            "scheduledLabel": "Ручная публикация",
        }
        item["slotKey"] = slot["slotKey"]
        item["slotLabel"] = slot["label"]
        item["slotKind"] = slot["kind"]
        item["scheduledLabel"] = slot["scheduledLabel"]

    origin = "panel_queue" if item.get("origin") == "queue" else "panel_manual"
    if item.get("origin") == "queue" or item.get("queuedFrom"):
        origin = "panel_queue"
    publish_reason = reason or (
        "Опубликовано из очереди панели"
        if origin == "panel_queue"
        else "Опубликовано вручную из панели"
    )
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        post_file = tmp_dir / "post.json"
        candidates_file = tmp_dir / "candidates.json"
        post_file.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
        candidates_file.write_text(json.dumps({"candidates": [], "newTelegramLastIds": {}}, ensure_ascii=False), encoding="utf-8")
        cmd = [
            sys.executable,
            str(BOT_DIR / "publisher.py"),
            "--post",
            str(post_file),
            "--cover",
            str(cover_path),
            "--candidates",
            str(candidates_file),
            "--state",
            str(state_path),
            "--config",
            str(config_path),
            "--panel-store",
            str(store_path),
            "--panel-output",
            str(snapshot_path),
            "--reason",
            publish_reason,
        ]
        if local_media is not None and media_type in ("image", "video"):
            cmd.extend(["--media", str(local_media), "--media-type", media_type])
        env = {
            "TARGET_CHANNEL": item_target,
            "DRY_RUN": "false",
            "MODERATION_ENABLED": "false",
            "FINAL_POST_ORIGIN": origin,
            "FINAL_POST_ID": item_id,
            "FINAL_PUBLISH_REASON": publish_reason,
            "PANEL_WORKER_URL": os.environ.get("PANEL_WORKER_URL")
            or os.environ.get("MODERATION_WORKER_URL")
            or "",
            "GITHUB_REPOSITORY": os.environ.get("GITHUB_REPOSITORY") or "AnonimProger/openagent",
            "FINAL_SLOT_KEY": str(slot.get("slotKey") or ""),
            "FINAL_SLOT_LABEL": str(slot.get("label") or ""),
            "FINAL_SLOT_SCHEDULED_MSK": str(slot.get("scheduledFor") or ""),
            "FINAL_SLOT_SCHEDULED_LABEL": str(slot.get("scheduledLabel") or ""),
            "FINAL_SLOT_KIND": str(slot.get("kind") or "main"),
            "FINAL_SLOT_RUBRIC": str(slot.get("rubric") or post.get("rubric") or ""),
        }
        result = _run(cmd, timeout=240, env=env)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()[-500:]
        raise ControlError(f"Публикация не удалась: {detail or 'publisher error'}")
    if item_target == "main":
        stamp = iso(now or now_utc())
        item["status"] = "published"
        item["publishedAt"] = stamp
        item["statusReason"] = publish_reason
        item["postId"] = item_id
        panel_store.record_history(item, "published", publish_reason, stamp)
    else:
        stamp = iso(now or now_utc())
        item["status"] = "published_test"
        item["publishedAt"] = stamp
        item["statusReason"] = "Отправлено в тестовый канал"
        panel_store.record_history(item, "published_test", item["statusReason"], stamp)
    item["updatedAt"] = iso(now or now_utc())
    item["lastError"] = None
    return item


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------


def _find_item(store: Dict[str, Any], item_id: str) -> Dict[str, Any]:
    item = panel_store.find_item(store, item_id)
    if item is None:
        raise ControlError(f"Пост {item_id} не найден")
    return item


def _save_and_snapshot(
    store_path: Path,
    store: Dict[str, Any],
    state_path: Path,
    config_path: Path,
    snapshot_path: Path,
) -> None:
    panel_store.save_store(store_path, store)
    panel_store.build_snapshot(state_path, store_path, config_path, snapshot_path)


def action_create_manual(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    item_id = panel_store.make_item_id("manual")
    headline = str(data.get("headline") or "").strip()[:200]
    text = str(data.get("text") or "").strip()
    if not headline:
        raise ControlError("Укажите заголовок поста")
    if not text:
        raise ControlError("Укажите текст поста")
    html_value = data.get("text_html")
    if isinstance(html_value, str) and html_value.strip():
        post_html = html_value.strip()
    else:
        post_html = plain_text_to_telegram_html(text)
    media = save_panel_media(data.get("media") or {}, item_id, media_dir)
    rubric = str(data.get("rubric") or "market_fintech").strip() or "market_fintech"
    visual = str(data.get("visualFormat") or "").strip()
    if media.get("type") == "video":
        visual = visual or "video_chart"
    elif media.get("type") == "image":
        visual = visual or "kpi_card"
    visual = visual or "plain_text"
    cover_payload = data.get("cover") if isinstance(data.get("cover"), dict) else {}
    cover = {
        "headline": str(cover_payload.get("headline") or headline),
        "subheadline": str(cover_payload.get("subheadline") or ""),
        "kpis": cover_payload.get("kpis") if isinstance(cover_payload.get("kpis"), list) else [],
        "chart": cover_payload.get("chart")
        if isinstance(cover_payload.get("chart"), dict)
        else {"enabled": False, "title": "", "labels": [], "values": []},
        "image_prompt_en": str(cover_payload.get("image_prompt_en") or ""),
    }
    post: Dict[str, Any] = {
        "should_post": True,
        "rubric": rubric,
        "rubric_label": rubric_label(config, rubric),
        "topic_fingerprint": headline,
        "post_html": post_html,
        "source_urls": [u for u in (data.get("source_urls") or []) if isinstance(u, str) and u.strip()],
        "cover": cover,
        "visual_format": visual,
        "modelUsed": None,
        "verifier_passed": True,
        "verifier_errors": [],
    }
    if isinstance(data.get("poll"), dict):
        post["poll"] = data["poll"]
        post["visual_format"] = "poll"
    target = str(data.get("target") or "proposal").strip().lower()
    ttl_hours = int(
        data.get("relevanceHours")
        or panel_store.RELEVANCE_TTL_HOURS.get(
            "poll" if post.get("visual_format") == "poll" else "manual", 72
        )
    )
    item = panel_store.normalize_item(
        {
            "id": item_id,
            "status": "proposed",
            "origin": "manual",
            "createdAt": iso(now_dt),
            "updatedAt": iso(now_dt),
            "headline": headline,
            "statusReason": "Создано вручную в панели",
            "post": post,
            "text": panel_store.strip_html(post_html),
            "textPreview": panel_store.strip_html(post_html)[:400],
            "media": media,
            "rubric": rubric,
            "rubricLabel": post["rubric_label"],
            "visualFormat": post["visual_format"],
            "sourceUrls": post["source_urls"],
            "expiresAt": iso(now_dt + timedelta(hours=ttl_hours)),
            "rationale": "Черновик создан вручную в панели FinAl.",
        }
    )
    panel_store.record_history(item, "proposed", item["statusReason"], iso(now_dt))
    store.setdefault("items", []).append(item)
    if target in ("queue", "queued"):
        slot = assign_slot(state, store, item, data.get("slotKey"), now=now_dt)
        apply_slot_to_item(item, slot)
        item["status"] = "queued"
        item["queuedFrom"] = "panel_manual"
        item["statusReason"] = "В очереди на " + str(item.get("scheduledLabel") or item["slotKey"])
        panel_store.record_history(item, "queued", item["statusReason"], iso(now_dt))
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        return {"ok": True, "item": item}
    if target in ("publish", "publish_now", "now"):
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        published = publish_item_via_publisher(
            item,
            item_id,
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
            snapshot_path=snapshot_path,
            media_dir=media_dir,
            target=str(data.get("channel") or "main"),
            reason="Опубликовано вручную из панели",
            now=now_dt,
        )
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        return {"ok": True, "item": published}
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_edit_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    post = copy.deepcopy(item.get("post") or {})
    changed: List[str] = []
    if "headline" in data and data.get("headline") is not None:
        headline = str(data["headline"]).strip()[:200]
        item["headline"] = headline
        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        cover = dict(cover)
        cover["headline"] = headline
        post["cover"] = cover
        post["topic_fingerprint"] = headline
        changed.append("заголовок")
    if data.get("text_html"):
        post["post_html"] = str(data["text_html"]).strip()
        changed.append("текст")
    elif data.get("text") is not None:
        post["post_html"] = plain_text_to_telegram_html(str(data["text"]))
        changed.append("текст")
    if data.get("rubric"):
        post["rubric"] = str(data["rubric"]).strip()
        post["rubric_label"] = rubric_label(config, post["rubric"])
        item["rubric"] = post["rubric"]
        item["rubricLabel"] = post["rubric_label"]
        changed.append("рубрика")
    if data.get("visualFormat"):
        post["visual_format"] = str(data["visualFormat"]).strip()
        item["visualFormat"] = post["visual_format"]
        changed.append("формат")
    if "media" in data:
        media = save_panel_media(data.get("media") or {}, item["id"], media_dir)
        if media:
            item["media"] = media
            if media.get("type") == "video":
                post["visual_format"] = "video_chart"
                item["visualFormat"] = "video_chart"
            changed.append("медиа")
        elif data.get("media") == {}:
            item["media"] = {}
            changed.append("медиа")
    post = normalize_post(post, item)
    item["post"] = post
    item["text"] = panel_store.strip_html(post.get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = "Отредактировано в панели" + (": " + ", ".join(changed) if changed else "")
    panel_store.record_history(item, str(item.get("status") or "proposed"), item["statusReason"], iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_ai_edit(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    instruction = str(data.get("instruction") or data.get("prompt") or "").strip()
    if not instruction:
        raise ControlError("Опишите, что нужно сделать с постом")
    post = normalize_post(item.get("post") or {}, item)
    try:
        try:
            import ai_editor
        except ImportError:  # pragma: no cover
            from fintech_bot import ai_editor  # type: ignore
        try:
            edited = ai_editor.edit_post_with_ai(
                post,
                instruction,
                config,
                model=(str(data.get("model")).strip() or None) if data.get("model") else None,
            )
        except ai_editor.AIEditorError as exc:  # type: ignore[attr-defined]
            raise ControlError(str(exc)) from exc
    except ControlError as exc:
        item["lastError"] = str(exc)
        item["updatedAt"] = iso(now_dt)
        panel_store.record_history(item, "error", str(exc), iso(now_dt))
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        raise
    edited = normalize_post(edited, item)
    item["post"] = edited
    item["headline"] = panel_store.headline_of(edited)
    item["text"] = panel_store.strip_html(edited.get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["rubric"] = edited.get("rubric")
    item["rubricLabel"] = edited.get("rubric_label") or rubric_label(config, str(edited.get("rubric") or ""))
    item["visualFormat"] = edited.get("visual_format")
    item["signalScore"] = edited.get("signal_score", item.get("signalScore"))
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = f"ИИ-доработка: {instruction[:160]}"
    item["aiEditedAt"] = iso(now_dt)
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "proposed"), item["statusReason"], iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def _proposal_from_post(
    post: Dict[str, Any],
    *,
    config: Dict[str, Any],
    now_dt: datetime,
    rationale: str,
    prefix: str = "proposal",
    item_id: Optional[str] = None,
) -> Dict[str, Any]:
    post = dict(post)
    post["should_post"] = True
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    title = str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl")
    rubric = str(post.get("rubric") or "market_fintech")
    visual = guess_visual_format(post)
    ttl = panel_store.RELEVANCE_TTL_HOURS.get("poll" if visual == "poll" else "main", 24)
    item = panel_store.normalize_item(
        {
            "id": item_id or panel_store.make_item_id(prefix),
            "status": "proposed",
            "origin": "ai",
            "createdAt": iso(now_dt),
            "updatedAt": iso(now_dt),
            "headline": title,
            "statusReason": rationale,
            "post": post,
            "text": panel_store.strip_html(post.get("post_html")),
            "textPreview": panel_store.strip_html(post.get("post_html"))[:400],
            "media": {},
            "rubric": rubric,
            "rubricLabel": post.get("rubric_label") or rubric_label(config, rubric),
            "visualFormat": visual,
            "signalScore": post.get("signal_score"),
            "sourceUrls": post.get("source_urls") or [],
            "rationale": rationale,
            "modelUsed": post.get("modelUsed"),
            "expiresAt": iso(now_dt + timedelta(hours=ttl)),
        }
    )
    panel_store.record_history(item, "proposed", rationale, iso(now_dt))
    return item


def action_generate_proposals(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    count = int(data.get("count") or 2)
    count = max(1, min(3, count))
    model = str(data.get("model") or "").strip()
    rubric = str(data.get("rubric") or "").strip()
    hints = [rubric] if rubric and rubric != "auto" else ["auto", "deep_signal", "market_fintech", "it_hype", "light_irony"]
    created: List[Dict[str, Any]] = []
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        candidates_path = tmp_dir / "candidates.json"
        collect_candidates(config_path, state_path, candidates_path)
        attempts = 0
        hint_index = 0
        errors: List[str] = []
        while len(created) < count and attempts < count + 1 and hint_index < len(hints) + count:
            hint = hints[hint_index % len(hints)]
            hint_index += 1
            attempts += 1
            out = tmp_dir / f"post_{attempts}.json"
            try:
                post = generate_post_file(
                    candidates_path,
                    out,
                    config_path=config_path,
                    state_path=state_path,
                    rubric_hint=hint,
                    model=model,
                    slot_kind="poll" if hint in ("poll", "poll_interactive") else "main",
                )
            except ControlError as exc:
                errors.append(str(exc))
                continue
            fingerprint = str(post.get("topic_fingerprint") or "").strip().lower()
            if fingerprint and any(
                str((existing.get("post") or {}).get("topic_fingerprint") or "").strip().lower() == fingerprint
                for existing in created
            ):
                continue
            item = _proposal_from_post(
                post,
                config=config,
                now_dt=now_dt,
                rationale="Предложение сгенерировано нейросетью по свежим источникам.",
            )
            store.setdefault("items", []).append(item)
            created.append(item)
    if not created:
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        raise ControlError(
            "Не удалось получить предложения: " + ("; ".join(errors[-2:]) if errors else "дубли тем")
        )
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "items": created, "count": len(created)}


def action_regenerate_text(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    rubric = str(data.get("rubric") or item.get("rubric") or item.get("post", {}).get("rubric") or "auto")
    model = str(data.get("model") or "").strip()
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        candidates_path = tmp_dir / "candidates.json"
        out = tmp_dir / "post.json"
        collect_candidates(config_path, state_path, candidates_path)
        post = generate_post_file(
            candidates_path,
            out,
            config_path=config_path,
            state_path=state_path,
            rubric_hint=rubric,
            model=model,
            slot_kind=item.get("slotKind") or ("poll" if rubric == "poll_interactive" else "main"),
        )
    post = normalize_post(post, item)
    # Generated media becomes stale; keep manually uploaded media if any.
    media = item.get("media") if isinstance(item.get("media"), dict) else {}
    if media.get("source") == "ai":
        _cleanup_previous_media(item, media_dir)
        item["media"] = {}
    item["post"] = post
    item["headline"] = panel_store.headline_of(post)
    item["text"] = panel_store.strip_html(post.get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["rubric"] = post.get("rubric")
    item["rubricLabel"] = post.get("rubric_label") or rubric_label(config, str(post.get("rubric") or ""))
    item["visualFormat"] = post.get("visual_format")
    item["signalScore"] = post.get("signal_score")
    item["sourceUrls"] = post.get("source_urls") or []
    item["modelUsed"] = post.get("modelUsed")
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = "Текст перегенерирован нейросетью"
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "proposed"), item["statusReason"], iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_regenerate_cover(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    video: bool = False,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if not isinstance(item.get("post"), dict) or not item["post"]:
        raise ControlError("У поста нет данных для генерации медиа")
    image_prompt = str(data.get("image_prompt") or data.get("imagePrompt") or "").strip()
    try:
        media = render_cover_media(
            item,
            config,
            media_dir,
            force_format="video_chart" if video else str(data.get("format") or "kpi_card"),
            image_prompt=image_prompt,
            update_item=True,
        )
    except ControlError as exc:
        item["lastError"] = str(exc)
        item["updatedAt"] = iso(now_dt)
        panel_store.record_history(item, "error", str(exc), iso(now_dt))
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        raise
    item["updatedAt"] = iso(now_dt)
    reason = "Видео-график перегенерирован" if media.get("type") == "video" else "Обложка перегенерирована"
    item["statusReason"] = reason
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "proposed"), reason, iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item, "media": media}


def action_queue_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") in ("published", "published_test", "moderation", "publishing"):
        raise ControlError("Этот пост уже опубликован или находится на модерации")
    if item.get("status") == "skipped":
        item["status"] = "proposed"
    slot_key = str(data.get("slotKey") or "").strip() or None
    slot = assign_slot(state, store, item, slot_key, now=now_dt)
    apply_slot_to_item(item, slot)
    item["status"] = "queued"
    item["queuedFrom"] = item.get("origin") or "ai"
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = "В очереди на " + str(item.get("scheduledLabel") or item["slotKey"])
    item["lastError"] = None
    panel_store.record_history(item, "queued", item["statusReason"], iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_unqueue_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") == "moderation":
        raise ControlError("Пост на модерации нельзя убрать из очереди — отклоните черновик")
    previous = item.get("slotLabel") or item.get("slotKey")
    for key in ("slotKey", "slotLabel", "slotKind", "slotRubric", "scheduledFor", "scheduledLabel"):
        item.pop(key, None)
    item["queuedFrom"] = None
    item["status"] = "proposed"
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = "Возвращён в предложения" + (f" (слот {previous})" if previous else "")
    panel_store.record_history(item, "proposed", item["statusReason"], iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_skip_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    reason = str(data.get("reason") or "Отклонено в панели").strip() or "Отклонено в панели"
    stamp = iso(now_dt)
    item["status"] = "skipped"
    item["statusReason"] = reason
    item["updatedAt"] = stamp
    panel_store.record_history(item, "skipped", reason, stamp)
    slot = descriptor_from_item(item)
    if slot and str(item.get("origin")) in ("ai", "queue", "panel_manual", "manual") and not state_store.is_slot_handled(state, slot["slotKey"]):
        state_store.record_slot(
            state,
            slot["slotKey"],
            "skipped",
            reason=reason,
            slot=slot,
            now_iso=stamp,
            origin=str(item.get("origin") or "panel"),
            channel="main",
            draft_id=item.get("draftId"),
            post_id=item.get("id"),
            headline=item.get("headline"),
            rubric=item.get("rubric"),
        )
        state_store.save_state(state_path, state)
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def action_remove_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    store = panel_store.load_store(store_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") in ("published", "published_test", "moderation"):
        raise ControlError("Нельзя удалить опубликованный пост или пост на модерации")
    store["items"] = [entry for entry in store.get("items") or [] if entry is not item and entry.get("id") != item.get("id")]
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "removed": item.get("id")}


def action_publish_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") in ("published", "published_test"):
        raise ControlError("Пост уже опубликован")
    slot = descriptor_from_item(item)
    if slot and state_store.is_slot_handled(state, slot["slotKey"]):
        existing = (state.get("slots") or {}).get(slot["slotKey"]) or {}
        if str(existing.get("status")) != "moderation_pending":
            raise ControlError(
                "Слот уже обработан: " + str(existing.get("reason") or existing.get("status") or "занят")
            )
    original_status = str(item.get("status") or "proposed")
    original_slot_keys = {
        key: item.get(key)
        for key in ("slotKey", "slotLabel", "slotKind", "slotRubric", "scheduledFor", "scheduledLabel")
    }
    item["status"] = "publishing"
    item["updatedAt"] = iso(now_dt)
    panel_store.record_history(item, "publishing", "Запущена публикация из панели", iso(now_dt))
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    try:
        published = publish_item_via_publisher(
            item,
            str(item["id"]),
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
            snapshot_path=snapshot_path,
            media_dir=media_dir,
            target=str(data.get("channel") or "main"),
            reason=str(data.get("reason") or "Опубликовано вручную из панели"),
            now=now_dt,
        )
    except ControlError as exc:
        item["status"] = original_status if original_status in ("proposed", "queued") else "proposed"
        if original_slot_keys.get("slotKey") is None:
            for key in original_slot_keys:
                item.pop(key, None)
        else:
            item.update(original_slot_keys)
        item["lastError"] = str(exc)
        item["updatedAt"] = iso(now_utc())
        panel_store.record_history(item, "error", str(exc), item["updatedAt"])
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        raise
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": published}


# ---------------------------------------------------------------------------
# Worker callbacks & tick
# ---------------------------------------------------------------------------


def handle_worker_callback(
    event: str,
    payload: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    draft_id = str(payload.get("draft_id") or payload.get("draftId") or "")
    item_id = str(payload.get("item_id") or payload.get("itemId") or "")
    item: Optional[Dict[str, Any]] = None
    if item_id:
        item = panel_store.find_item(store, item_id)
    if item is None and draft_id:
        for entry in store.get("items") or []:
            if isinstance(entry, dict) and str(entry.get("draftId") or "") == draft_id:
                item = entry
                break
    if item is None and draft_id:
        item = panel_store.find_item(store, f"mod-{draft_id}")
    stamp = iso(now_dt)
    headline = str(payload.get("headline") or (item or {}).get("headline") or "FinAl")
    rubric = str(payload.get("rubric") or (item or {}).get("rubric") or "")

    if event == "final_published":
        auto = bool(payload.get("auto"))
        reason = (
            "Автопубликация через премодерацию (90 минут)"
            if auto
            else "Опубликовано после премодерации в Telegram"
        )
        published_at = stamp
        if payload.get("published_at"):
            published_at = iso(datetime.fromtimestamp(float(payload["published_at"]) / 1000.0, tz=timezone.utc))
        if item is None:
            item = panel_store.normalize_item(
                {
                    "id": f"mod-{draft_id or panel_store.make_item_id('draft')}",
                    "status": "published",
                    "origin": "ai",
                    "createdAt": published_at,
                    "updatedAt": published_at,
                    "headline": headline,
                    "rubric": rubric,
                    "rubricLabel": rubric_label(config, rubric) if rubric else "",
                    "draftId": draft_id or None,
                    "slotKey": payload.get("slot_key") or None,
                    "slotLabel": payload.get("slot_label") or None,
                    "post": {
                        "should_post": True,
                        "rubric": rubric,
                        "topic_fingerprint": headline,
                        "post_html": "",
                        "source_urls": [],
                        "cover": {"headline": headline},
                        "visual_format": "plain_text",
                        "signal_score": payload.get("signal_score"),
                    },
                    "text": "",
                    "sourceUrls": [],
                    "media": {},
                }
            )
            store.setdefault("items", []).append(item)
        item["status"] = "published"
        item["publishedAt"] = published_at
        item["statusReason"] = reason
        item["updatedAt"] = published_at
        if draft_id:
            item["draftId"] = draft_id
        panel_store.record_history(item, "published", reason, published_at)
        slot = descriptor_from_item(item)
        if slot is None and draft_id:
            slot = None
        post = item.get("post") if isinstance(item.get("post"), dict) else {}
        post_for_state = dict(post)
        post_for_state.setdefault("should_post", True)
        post_for_state.setdefault("cover", {"headline": headline})
        post_for_state.setdefault("topic_fingerprint", headline)
        if not post_for_state.get("rubric") and rubric:
            post_for_state["rubric"] = rubric
        state_store.append_published_post(
            state,
            config,
            post_for_state,
            published_at,
            slot=slot,
            origin=str(item.get("origin") or "auto"),
            reason=reason,
            channel="main",
            post_id=str(item.get("id")),
        )
        state["lastRunAt"] = published_at
        state_store.save_state(state_path, state)
    elif event == "final_skipped":
        reason = "Отклонено на премодерации в Telegram"
        if payload.get("reason"):
            reason = str(payload["reason"])
        if item is not None:
            item["status"] = "skipped"
            item["statusReason"] = reason
            item["updatedAt"] = stamp
            panel_store.record_history(item, "skipped", reason, stamp)
            slot = descriptor_from_item(item)
            if slot:
                state_store.record_slot(
                    state,
                    slot["slotKey"],
                    "skipped",
                    reason=reason,
                    slot=slot,
                    now_iso=stamp,
                    origin=str(item.get("origin") or "auto"),
                    channel="main",
                    draft_id=draft_id or item.get("draftId"),
                    post_id=item.get("id"),
                    headline=item.get("headline"),
                    rubric=item.get("rubric"),
                )
                state_store.save_state(state_path, state)
        elif payload.get("slot_key"):
            state_store.record_slot(
                state,
                str(payload["slot_key"]),
                "skipped",
                reason=reason,
                now_iso=stamp,
                origin="auto",
                channel="main",
                draft_id=draft_id,
            )
            state_store.save_state(state_path, state)
    elif event == "final_regenerate":
        if item is None:
            raise ControlError("Черновик для перегенерации не найден")
        reason = "Отправлено на перегенерацию из Telegram"
        old_slot = descriptor_from_item(item)
        if old_slot:
            state_store.record_slot(
                state,
                old_slot["slotKey"],
                "cancelled",
                reason=reason,
                slot=old_slot,
                now_iso=stamp,
                origin=str(item.get("origin") or "auto"),
                channel="main",
                draft_id=draft_id or item.get("draftId"),
                post_id=item.get("id"),
                headline=item.get("headline"),
                rubric=item.get("rubric"),
            )
            state_store.save_state(state_path, state)
            item["previousSlotKey"] = old_slot["slotKey"]
            for key in ("slotKey", "slotLabel", "slotKind", "slotRubric", "scheduledFor", "scheduledLabel"):
                item.pop(key, None)
        item["status"] = "regenerating"
        item["statusReason"] = reason
        item["updatedAt"] = stamp
        panel_store.record_history(item, "regenerating", reason, stamp)
        _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
        return action_regenerate_text(
            {"itemId": item["id"]},
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
            snapshot_path=snapshot_path,
            media_dir=media_dir,
            now=now_dt,
        )
    else:
        raise ControlError(f"Неизвестное событие: {event}")
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": True, "item": item}


def due_queue_items(
    store: Dict[str, Any],
    state: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Return (due_items, expired_items) for status=queued items."""
    now_dt = now or now_utc()
    due: List[Dict[str, Any]] = []
    expired: List[Dict[str, Any]] = []
    for item in store.get("items") or []:
        if not isinstance(item, dict) or item.get("status") != "queued":
            continue
        slot_key = str(item.get("slotKey") or "")
        slot_dt = parse_iso(item.get("scheduledFor"))
        if not slot_key or slot_dt is None:
            due.append(item)
            continue
        delta = (now_dt - slot_dt).total_seconds() / 60.0
        if delta > planner.WINDOW_MINUTES:
            expired.append(item)
        elif delta >= -planner.EARLY_MINUTES:
            if state_store.is_slot_handled(state, slot_key):
                expired.append(item)
            else:
                due.append(item)
    return due, expired


def action_tick(
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    due, expired = due_queue_items(store, state, now_dt)
    results: List[Dict[str, Any]] = []
    errors: List[str] = []
    stamp = iso(now_dt)
    for item in expired:
        slot = descriptor_from_item(item)
        reason = "Слот истёк или уже занят другим постом — очередь не опубликована"
        item["status"] = "skipped"
        item["statusReason"] = reason
        item["updatedAt"] = stamp
        panel_store.record_history(item, "skipped", reason, stamp)
        if slot and not state_store.is_slot_handled(state, slot["slotKey"]):
            state_store.record_slot(
                state,
                slot["slotKey"],
                "skipped",
                reason=reason,
                slot=slot,
                now_iso=stamp,
                origin=str(item.get("origin") or "panel_queue"),
                channel="main",
                post_id=item.get("id"),
                headline=item.get("headline"),
                rubric=item.get("rubric"),
            )
            state_store.save_state(state_path, state)
    for item in due:
        try:
            result = action_publish_item(
                {"itemId": item["id"], "reason": "Опубликовано из очереди панели"},
                config=config,
                config_path=config_path,
                state_path=state_path,
                store_path=store_path,
                snapshot_path=snapshot_path,
                media_dir=media_dir,
                now=now_dt,
            )
            results.append({"itemId": item["id"], "ok": True})
        except ControlError as exc:
            errors.append(f"{item.get('id')}: {exc}")
            # Reload store because action_publish_item may have updated it.
            store = panel_store.load_store(store_path)
            state = state_store.load_state(state_path)
            current = panel_store.find_item(store, str(item.get("id")))
            if current is not None:
                tries = int(current.get("publishAttempts") or 0) + 1
                current["publishAttempts"] = tries
                current["lastError"] = str(exc)
                current["updatedAt"] = iso(now_utc())
                panel_store.record_history(current, str(current.get("status") or "queued"), str(exc), current["updatedAt"])
                if tries >= 3:
                    current["status"] = "failed"
                    current["statusReason"] = "Не удалось опубликовать после 3 попыток: " + str(exc)
    _save_and_snapshot(store_path, store, state_path, config_path, snapshot_path)
    return {"ok": not errors, "published": results, "expired": [it.get("id") for it in expired], "errors": errors}


# ---------------------------------------------------------------------------
# Preflight & dispatch
# ---------------------------------------------------------------------------


def resolve_event(args: argparse.Namespace) -> Tuple[str, Dict[str, Any], str]:
    env_event = os.environ.get("PANEL_EVENT", "").strip()
    event = (args.event or "").strip()
    if not event:
        if env_event:
            event = env_event
        else:
            gh_event = os.environ.get("GITHUB_EVENT_NAME", "").strip()
            if gh_event == "schedule":
                event = "final_panel_tick"
            elif gh_event == "workflow_dispatch":
                event = "final_panel_action"
            elif gh_event == "repository_dispatch":
                event = env_event or "final_panel_action"
            else:
                event = "final_panel_action"
    payload: Dict[str, Any] = {}
    raw_payload = (args.payload or "").strip() or os.environ.get("PANEL_PAYLOAD", "").strip()
    if raw_payload:
        try:
            loaded = json.loads(raw_payload)
            if isinstance(loaded, dict):
                payload = loaded
        except json.JSONDecodeError:
            payload = {}
    if not payload:
        event_path = os.environ.get("GITHUB_EVENT_PATH", "").strip()
        if event_path and Path(event_path).is_file():
            loaded = load_json(Path(event_path), {})
            if isinstance(loaded, dict):
                if isinstance(loaded.get("client_payload"), dict):
                    payload = loaded["client_payload"]
                elif isinstance(loaded.get("inputs"), dict):
                    payload = loaded["inputs"]
    action = (args.action or os.environ.get("PANEL_ACTION", "")).strip()
    if not action and event == "final_panel_action":
        action = str(payload.get("action") or "").strip()
    return event, payload, action


def preflight(event: str, payload: Dict[str, Any], action: str, args: argparse.Namespace) -> Dict[str, Any]:
    state_path = Path(args.state)
    store_path = Path(args.store)
    state = state_store.load_state(state_path)
    store = panel_store.load_store(store_path)
    should_run = True
    needs_llm = False
    needs_media = False
    reason = ""
    if event in ("final_published", "final_skipped"):
        should_run = True
        reason = "telegram_callback"
    elif event in ("final_regenerate",):
        should_run = True
        needs_llm = True
        reason = "telegram_regenerate"
    elif event == "final_panel_tick" or event == "schedule":
        due, expired = due_queue_items(store, state, now=None)
        should_run = bool(due or expired)
        needs_media = bool(due)
        reason = f"due={len(due)},expired={len(expired)}"
    elif event == "final_panel_action":
        data = payload.get("payload") if isinstance(payload.get("payload"), dict) else payload
        if action == "create_manual":
            target = str(data.get("target") or "proposal")
            should_run = True
            needs_media = target in ("publish", "publish_now", "now")
        else:
            should_run = True
            needs_llm = action in LLM_ACTIONS
            needs_media = action in MEDIA_ACTIONS
        reason = f"action={action or 'unknown'}"
    else:
        should_run = True
        needs_llm = True
        reason = "generic_action"
    return {
        "should_run": should_run,
        "needs_llm": needs_llm,
        "needs_media": needs_media,
        "reason": reason,
        "event": event,
        "action": action,
    }


def write_github_output(path: str, values: Dict[str, Any]) -> None:
    if not path:
        return
    lines = []
    for key, value in values.items():
        if isinstance(value, bool):
            value = "true" if value else "false"
        text = str(value).replace("\n", " ")
        lines.append(f"{key}={text}")
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def run_action(
    action: str,
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    snapshot_path: Path,
    media_dir: Path,
    event: str,
    payload: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    kwargs = dict(
        config=config,
        config_path=config_path,
        state_path=state_path,
        store_path=store_path,
        snapshot_path=snapshot_path,
        media_dir=media_dir,
        now=now,
    )
    if event in ("final_published", "final_skipped", "final_regenerate"):
        return handle_worker_callback(event, payload, **kwargs)
    if action == "refresh":
        panel_store.build_snapshot(state_path, store_path, config_path, snapshot_path)
        return {"ok": True, "refreshed": True}
    if action in ("generate_proposals", "generate_proposal"):
        return action_generate_proposals(data, **kwargs)
    if action == "create_manual":
        return action_create_manual(data, **kwargs)
    if action == "edit_item":
        return action_edit_item(data, **kwargs)
    if action == "ai_edit":
        return action_ai_edit(data, **kwargs)
    if action == "regenerate_text":
        return action_regenerate_text(data, **kwargs)
    if action == "regenerate_cover":
        return action_regenerate_cover(data, video=False, **kwargs)
    if action == "regenerate_video":
        return action_regenerate_cover(data, video=True, **kwargs)
    if action == "queue_item":
        return action_queue_item(data, **kwargs)
    if action == "unqueue_item":
        return action_unqueue_item(data, **kwargs)
    if action == "skip_item":
        return action_skip_item(data, **kwargs)
    if action == "remove_item":
        return action_remove_item(data, **kwargs)
    if action == "publish_item":
        return action_publish_item(data, **kwargs)
    raise ControlError(f"Неизвестное действие панели: {action}")


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    parser = argparse.ArgumentParser(description="FinAl panel control CLI")
    parser.add_argument("--event", default="")
    parser.add_argument("--payload", default="")
    parser.add_argument("--action", default="")
    parser.add_argument("--state", default=str(BOT_DIR / "state.json"))
    parser.add_argument("--store", default=str(BOT_DIR / "panel_store.json"))
    parser.add_argument("--config", default=str(BOT_DIR / "config.json"))
    parser.add_argument("--snapshot", default=str(ROOT / "final_panel.json"))
    parser.add_argument("--media-dir", default=str(BOT_DIR / "panel_media"))
    parser.add_argument("--github-output", default="")
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--now", default="")
    args = parser.parse_args()

    event, payload, action = resolve_event(args)
    if args.preflight:
        result = preflight(event, payload, action, args)
        write_github_output(args.github_output, result)
        print(json.dumps(result, ensure_ascii=False))
        return 0

    config_path = Path(args.config)
    state_path = Path(args.state)
    store_path = Path(args.store)
    snapshot_path = Path(args.snapshot)
    media_dir = Path(args.media_dir)
    config = load_json(config_path, {})
    now_dt: Optional[datetime] = None
    if args.now:
        now_dt = parse_iso(args.now)
    if args.now and now_dt is None:
        log.error("Invalid --now value")
        return 2
    data = payload.get("payload") if isinstance(payload.get("payload"), dict) else payload

    if event == "final_panel_tick" or (event == "schedule" and not args.action):
        result = action_tick(
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
            snapshot_path=snapshot_path,
            media_dir=media_dir,
            now=now_dt,
        )
        write_github_output(args.github_output, {"result": "ok" if result.get("ok") else "partial"})
        print(json.dumps(result, ensure_ascii=False))
        return 0 if result.get("ok") else 0
    try:
        result = run_action(
            action,
            data if isinstance(data, dict) else {},
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
            snapshot_path=snapshot_path,
            media_dir=media_dir,
            event=event,
            payload=payload,
            now=now_dt,
        )
    except ControlError as exc:
        log.error("%s", exc)
        # Always refresh the public snapshot so the panel sees the stored error.
        try:
            store = panel_store.load_store(store_path)
            item_id = str((data or {}).get("itemId") or (data or {}).get("id") or "")
            item = panel_store.find_item(store, item_id) if item_id else None
            if item is not None:
                item["lastError"] = str(exc)
                item["updatedAt"] = iso(now_utc())
                panel_store.record_history(item, str(item.get("status") or "error"), str(exc), item["updatedAt"])
                panel_store.save_store(store_path, store)
            panel_store.build_snapshot(state_path, store_path, config_path, snapshot_path)
        except Exception:  # noqa: BLE001
            pass
        write_github_output(args.github_output, {"result": "error", "error": str(exc)})
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1
    except Exception as exc:  # noqa: BLE001
        log.exception("Unhandled control error")
        write_github_output(args.github_output, {"result": "error", "error": f"{type(exc).__name__}: {exc}"})
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}, ensure_ascii=False))
        return 1
    write_github_output(args.github_output, {"result": "ok"})
    print(json.dumps({"ok": True, "event": event, "action": action, "result": result}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
