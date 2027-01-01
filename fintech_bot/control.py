#!/usr/bin/env python3
"""FinAl Studio control actions executed by GitHub Actions.

Heavy operations (`generate_proposals`, `ai_edit`, `regenerate_text`,
`regenerate_cover`, `regenerate_video`, `publish_now`, ...) are dispatched from
the Cloudflare Pages Function `/api/final/action` into `final-control.yml`
which runs this module with workflow_dispatch inputs.  Media is stored in the
private draft release `final-media-vault` through the GitHub Releases API.
"""

from __future__ import annotations

import argparse
import base64
import copy
import json
import logging
import mimetypes
import os
import re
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
    import publish_gate
    import state_store
except ImportError:  # pragma: no cover
    from fintech_bot import panel_store, planner, publish_gate, state_store  # type: ignore

ROOT = Path(__file__).resolve().parent.parent
BOT_DIR = Path(__file__).resolve().parent
MSK = timezone(timedelta(hours=3))

MEDIA_RELEASE_TAG = "final-media-vault"
MEDIA_MAX_IMAGE_BYTES = 10 * 1024 * 1024
MEDIA_MAX_VIDEO_BYTES = 25 * 1024 * 1024
MEDIA_ORPHAN_DAYS = 14
ALLOWED_IMAGE_MIMES = {"image/jpeg", "image/png", "image/webp"}
ALLOWED_VIDEO_MIMES = {"video/mp4", "video/quicktime", "video/webm"}

LLM_ACTIONS = {
    "generate_proposals",
    "generate_proposal",
    "ai_edit",
    "regenerate_text",
    "regenerate_cover",
    "regenerate_video",
}
MEDIA_ACTIONS = {
    "regenerate_cover",
    "regenerate_video",
    "publish_now",
    "publish_item",
}
ALLOWED_ACTIONS = {
    "refresh",
    "final_panel_action",
    "final_panel_tick",
    "action_tick",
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
    "skip_item",
    "remove_item",
    "publish_now",
    "publish_item",
    "update_settings",
}

log = logging.getLogger("fintech.control")


class ControlError(RuntimeError):
    """User-facing control action failure."""


class PublishBlockedError(ControlError):
    """Non-retryable publish block (duplicate slot/post or quality gate)."""


def _requests():
    try:
        import requests
    except ImportError as exc:  # pragma: no cover - preflight runs without deps
        raise ControlError("Не установлена библиотека requests") from exc
    return requests


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def parse_iso(value: Any) -> Optional[datetime]:
    return panel_store.parse_iso(value)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat()


def load_json(path: Path, default: Any) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return default


def sanitize_id(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "-", str(value or "item")).strip("-") or "item"


def rubric_label(config: Dict[str, Any], rubric: str) -> str:
    for entry in config.get("rubrics") or []:
        if isinstance(entry, dict) and entry.get("id") == rubric:
            return str(entry.get("label") or rubric)
    return {"poll_interactive": "ОПРОС", "weekly_digest": "ДАЙДЖЕСТ"}.get(rubric, rubric)


def plain_text_to_telegram_html(text: str) -> str:
    raw = str(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not raw:
        return ""
    escaped = raw.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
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
    result = dict(post or {})
    result["should_post"] = True
    if not isinstance(result.get("source_urls"), list):
        result["source_urls"] = []
    cover = result.get("cover") if isinstance(result.get("cover"), dict) else {}
    cover = dict(cover)
    if not cover.get("headline"):
        cover["headline"] = str(item.get("headline") or result.get("topic_fingerprint") or "FinAl")
    result["cover"] = cover
    result["visual_format"] = guess_visual_format(result)
    if not result.get("topic_fingerprint"):
        result["topic_fingerprint"] = cover.get("headline") or "FinAl"
    return result


def _sync_verification_fields(item: Dict[str, Any], post: Dict[str, Any]) -> None:
    for key in ("verifier_passed", "verifier_errors", "verifier_report", "nli"):
        value = post.get(key)
        if value is None:
            item.pop(key, None)
        else:
            item[key] = value


def _clear_verification_fields(item: Dict[str, Any], post: Dict[str, Any]) -> None:
    """A manual content edit invalidates the previous automated verification."""
    for key in ("verifier_passed", "verifier_errors", "verifier_report", "nli"):
        item.pop(key, None)
        post.pop(key, None)
    item.pop("qualityGate", None)
    if item.get("errorType") in ("quality_gate", "publish_blocked"):
        item.pop("errorType", None)
        item["lastError"] = None


def _gate_post_for_item(item: Dict[str, Any]) -> Dict[str, Any]:
    post = normalize_post(item.get("post") or {}, item)
    for key in ("verifier_passed", "verifier_errors", "verifier_report", "nli"):
        if post.get(key) is None and item.get(key) is not None:
            post[key] = item.get(key)
    # Fail closed when either persisted layer says verification failed.
    if item.get("verifier_passed") is False:
        post["verifier_passed"] = False
    item_report = item.get("verifier_report")
    if isinstance(item_report, dict) and item_report.get("passed") is False:
        post["verifier_report"] = item_report
    item_nli = item.get("nli")
    if isinstance(item_nli, dict) and not isinstance(post.get("nli"), dict):
        post["nli"] = item_nli
    return post


def _run(
    cmd: List[str],
    timeout: int = 300,
    env: Optional[Dict[str, str]] = None,
) -> subprocess.CompletedProcess:
    merged = os.environ.copy()
    if env:
        for key, value in env.items():
            if value is not None:
                merged[str(key)] = str(value)
    return subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=merged,
    )


# ---------------------------------------------------------------------------
# GitHub Releases media vault
# ---------------------------------------------------------------------------


def github_release_config() -> Tuple[str, str]:
    token = (
        os.environ.get("GITHUB_TOKEN")
        or os.environ.get("GH_TOKEN")
        or os.environ.get("GITHUB_PAT")
        or ""
    ).strip()
    repo_full = (os.environ.get("GITHUB_REPOSITORY") or "AnonimProger/openagent").strip()
    if not token:
        raise ControlError("GITHUB_TOKEN не настроен для хранилища медиа")
    return token, repo_full


def _gh_headers(token: str, accept: str = "application/vnd.github+json") -> Dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "Accept": accept,
        "X-GitHub-Api-Version": "2022-11-28",
    }


def ensure_media_release() -> int:
    requests = _requests()
    token, repo_full = github_release_config()
    base = f"https://api.github.com/repos/{repo_full}/releases"
    headers = _gh_headers(token)
    response = requests.get(
        f"{base}/tags/{MEDIA_RELEASE_TAG}",
        headers=headers,
        timeout=30,
    )
    if response.status_code == 200:
        try:
            return int(response.json()["id"])
        except (ValueError, KeyError, TypeError) as exc:
            raise ControlError("GitHub вернул некорректные данные релиза медиа") from exc
    if response.status_code != 404:
        raise ControlError(f"Не удалось открыть релиз медиа: HTTP {response.status_code}")
    created = requests.post(
        base,
        headers=headers,
        json={
            "tag_name": MEDIA_RELEASE_TAG,
            "name": "FinAl private media vault",
            "body": "Private media assets for FinAl Studio (draft release).",
            "draft": True,
            "prerelease": False,
        },
        timeout=30,
    )
    if created.status_code not in (200, 201):
        raise ControlError(f"Не удалось создать релиз медиа: HTTP {created.status_code}")
    try:
        return int(created.json()["id"])
    except (ValueError, KeyError, TypeError) as exc:
        raise ControlError("GitHub вернул некорректные данные релиза медиа") from exc


def upload_release_asset(path: Path, mime: str, name: str) -> Dict[str, Any]:
    requests = _requests()
    if not path.is_file():
        raise ControlError(f"Файл медиа не найден: {path.name}")
    size = path.stat().st_size
    kind = "video" if str(mime).startswith("video/") else "image"
    limit = MEDIA_MAX_VIDEO_BYTES if kind == "video" else MEDIA_MAX_IMAGE_BYTES
    if size <= 0:
        raise ControlError("Пустой файл медиа")
    if size > limit:
        raise ControlError(
            f"Медиа больше лимита ({limit // (1024 * 1024)} МБ для {'видео' if kind == 'video' else 'изображений'})"
        )
    token, repo_full = github_release_config()
    release_id = ensure_media_release()
    url = f"https://uploads.github.com/repos/{repo_full}/releases/{release_id}/assets"
    response = requests.post(
        url,
        params={"name": name},
        headers=_gh_headers(token, "application/vnd.github+json"),
        data=path.read_bytes(),
        timeout=120,
    )
    if response.status_code not in (200, 201):
        raise ControlError(f"Загрузка медиа не удалась: HTTP {response.status_code}")
    payload = response.json()
    return {
        "asset_id": str(payload.get("id")),
        "type": kind,
        "mime": str(mime),
        "name": name,
        "size": size,
        "url": f"/api/final/media?asset_id={payload.get('id')}",
        "preview": f"/api/final/media?asset_id={payload.get('id')}",
        "source": "upload",
        "uploadedAt": iso(now_utc()),
    }


def delete_release_asset(asset_id: str) -> None:
    try:
        requests = _requests()
        token, repo_full = github_release_config()
        requests.delete(
            f"https://api.github.com/repos/{repo_full}/releases/assets/{asset_id}",
            headers=_gh_headers(token),
            timeout=30,
        )
    except Exception:  # noqa: BLE001 - cleanup is best-effort
        pass


def cleanup_orphaned_media(store: Dict[str, Any], now: Optional[datetime] = None) -> List[str]:
    """Delete private assets that are no longer referenced and older than 14 days."""
    now_dt = now or now_utc()
    referenced = set()
    for item in store.get("items") or []:
        if not isinstance(item, dict):
            continue
        media = item.get("media") if isinstance(item.get("media"), dict) else {}
        if media.get("asset_id"):
            referenced.add(str(media["asset_id"]))
    removed: List[str] = []
    try:
        requests = _requests()
        token, repo_full = github_release_config()
        headers = _gh_headers(token)
        release_resp = requests.get(
            f"https://api.github.com/repos/{repo_full}/releases/tags/{MEDIA_RELEASE_TAG}",
            headers=headers,
            timeout=30,
        )
        if release_resp.status_code != 200:
            return removed
        release_id = release_resp.json().get("id")
        page = 1
        while True:
            assets_resp = requests.get(
                f"https://api.github.com/repos/{repo_full}/releases/{release_id}/assets",
                headers=headers,
                params={"per_page": 100, "page": page},
                timeout=30,
            )
            if assets_resp.status_code != 200:
                break
            assets = assets_resp.json()
            if not isinstance(assets, list) or not assets:
                break
            for asset in assets:
                if not isinstance(asset, dict):
                    continue
                asset_id = str(asset.get("id") or "")
                if not asset_id or asset_id in referenced:
                    continue
                created = parse_iso(asset.get("created_at"))
                if created and (now_dt - created) > timedelta(days=MEDIA_ORPHAN_DAYS):
                    requests.delete(
                        f"https://api.github.com/repos/{repo_full}/releases/assets/{asset_id}",
                        headers=headers,
                        timeout=30,
                    )
                    removed.append(asset_id)
            if len(assets) < 100:
                break
            page += 1
    except Exception:  # noqa: BLE001 - cleanup must never break actions
        return removed
    return removed


def _guess_mime(name: str, given: str = "") -> str:
    if given:
        return given.lower()
    guessed = mimetypes.guess_type(name)[0] or ""
    if guessed == "image/jpg":
        guessed = "image/jpeg"
    return guessed.lower()


def _validate_mime(mime: str, filename: str = "") -> str:
    mime = _guess_mime(filename, mime)
    if mime in ALLOWED_IMAGE_MIMES or mime in ALLOWED_VIDEO_MIMES:
        return mime
    ext = Path(filename or "").suffix.lower()
    mapping = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".mp4": "video/mp4",
        ".mov": "video/quicktime",
        ".webm": "video/webm",
    }
    if ext in mapping:
        return mapping[ext]
    raise ControlError(f"Неподдерживаемый тип медиа: {mime or 'неизвестно'}")


def upload_media_file(path: Path, mime: str = "", name: str = "") -> Dict[str, Any]:
    """Validate and upload a local media file into the private draft release."""
    mime = _validate_mime(_guess_mime(name or path.name, mime), name or path.name)
    final_name = name or path.name
    return upload_release_asset(path, mime, final_name)


def store_media_input(media: Any, item_id: str) -> Dict[str, Any]:
    """Persist inline base64 / data URL / temporary local media into the vault."""
    if not isinstance(media, dict):
        return {}
    if media.get("asset_id") or media.get("assetId"):
        asset_id = str(media.get("asset_id") or media.get("assetId"))
        mime = str(media.get("mime") or "")
        kind = str(media.get("type") or ("video" if mime.startswith("video/") else "image"))
        return {
            "asset_id": asset_id,
            "type": "video" if kind == "video" or mime.startswith("video/") else "image",
            "mime": mime or ("video/mp4" if kind == "video" else "image/png"),
            "name": str(media.get("name") or f"{asset_id}"),
            "size": int(media.get("size") or 0),
            "url": f"/api/final/media?asset_id={asset_id}",
            "preview": f"/api/final/media?asset_id={asset_id}",
        }
    data_b64 = media.get("data_base64")
    data_url = media.get("data_url")
    filename = str(media.get("name") or f"{sanitize_id(item_id)}.bin")
    mime = str(media.get("mime") or "")
    if not data_b64 and isinstance(data_url, str) and data_url.startswith("data:"):
        match = re.match(r"^data:([^;,]+)?(;base64)?,(.*)$", data_url, re.S)
        if match and match.group(2):
            mime = match.group(1) or mime
            data_b64 = match.group(3)
    local_path = media.get("path") or media.get("ref")
    with tempfile.TemporaryDirectory() as tmp:
        if data_b64:
            try:
                raw = base64.b64decode(data_b64, validate=False)
            except Exception as exc:  # noqa: BLE001
                raise ControlError("Не удалось декодировать медиа") from exc
            if not mime:
                mime = _guess_mime(filename)
            mime = _validate_mime(mime, filename)
            ext = "." + (mimetypes.guess_extension(mime) or ".bin").lstrip(".")
            if mime == "image/jpeg":
                ext = ".jpg"
            target = Path(tmp) / f"{sanitize_id(item_id)}{ext}"
            target.write_bytes(raw)
            return upload_media_file(target, mime, f"{sanitize_id(item_id)}{ext}")
        if isinstance(local_path, str) and local_path:
            candidate = Path(local_path)
            if not candidate.is_absolute():
                candidate = ROOT / local_path
            if candidate.is_file():
                mime = _validate_mime(mime or _guess_mime(candidate.name), candidate.name)
                return upload_media_file(candidate, mime, f"{sanitize_id(item_id)}-{int(time.time())}{candidate.suffix}")
    return {}


# ---------------------------------------------------------------------------
# Slots & queue helpers
# ---------------------------------------------------------------------------


def slot_descriptor_from_slot(slot: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "slotKey": slot.get("slot_key") or slot.get("slotKey"),
        "label": slot.get("label") or slot.get("slotKey"),
        "kind": slot.get("kind") or "main",
        "rubric": slot.get("rubric"),
        "scheduledFor": slot.get("scheduledFor") or slot.get("scheduled_utc") or slot.get("scheduled_msk"),
        "scheduledLabel": slot.get("scheduledLabel")
        or slot.get("scheduled_msk_label")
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
        if not isinstance(entry, dict) or entry.get("id") == exclude_id:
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
    delta_ok = [
        s
        for s in slots
        if s["delta_minutes"] <= 0
        and not state_store.is_slot_handled(state, s["slot_key"])
        and s["slot_key"] not in occupied
    ]
    if not delta_ok:
        delta_ok = [
            s
            for s in slots
            if -planner.EARLY_MINUTES <= s["delta_minutes"] <= planner.WINDOW_MINUTES
            and not state_store.is_slot_handled(state, s["slot_key"])
            and s["slot_key"] not in occupied
        ]
    wanted_kind = panel_store.derive_slot_kind(item)
    if wanted_kind in ("poll", "digest"):
        matching = [s for s in delta_ok if s["kind"] == wanted_kind]
        if not matching:
            raise ControlError(
                "В расписании нет свободного слота для "
                + ("опроса" if wanted_kind == "poll" else "дайджеста")
            )
        return min(matching, key=lambda s: abs(s["delta_minutes"]))
    if not delta_ok:
        raise ControlError("В расписании нет свободных слотов")
    main_slots = [s for s in delta_ok if s["kind"] == "main"]
    pool = main_slots or delta_ok
    pool.sort(key=lambda s: abs(s["delta_minutes"]))
    return pool[0]


def apply_slot_to_item(item: Dict[str, Any], slot: Dict[str, Any]) -> None:
    descriptor = slot_descriptor_from_slot(slot)
    item["slotKey"] = descriptor["slotKey"]
    item["slotLabel"] = descriptor["label"]
    item["slotKind"] = descriptor["kind"]
    item["slotRubric"] = descriptor["rubric"]
    item["scheduledFor"] = descriptor["scheduledFor"]
    item["scheduled_at"] = descriptor["scheduledFor"]
    item["scheduledLabel"] = descriptor["scheduledLabel"]
    slot_dt = parse_iso(descriptor["scheduledFor"])
    if slot_dt:
        item["expiresAt"] = iso(slot_dt + timedelta(hours=6))


def clear_slot(item: Dict[str, Any]) -> None:
    for key in (
        "slotKey",
        "slotLabel",
        "slotKind",
        "slotRubric",
        "scheduledFor",
        "scheduled_at",
        "scheduledLabel",
    ):
        item.pop(key, None)


def scheduled_value_from_data(data: Dict[str, Any]) -> Optional[str]:
    """Return an explicit publication timestamp from panel/control payloads."""
    for key in ("scheduledFor", "scheduled_at", "scheduledAt", "scheduled_for"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def custom_slot_descriptor(
    item: Dict[str, Any],
    scheduled_value: Any,
    *,
    kind: Optional[str] = None,
) -> Dict[str, Any]:
    """Build a planner/publisher-compatible descriptor for an arbitrary date/time.

    Mirrors the Pages Function custom slot shape: the slot key is derived from
    the UTC date and the item id, while the exact UTC timestamp is persisted in
    ``scheduledFor``/``scheduled_at`` so planner.py can evaluate it even when it
    is outside the preset content-plan window.
    """
    due_dt = parse_iso(scheduled_value)
    if due_dt is None:
        raise ControlError("Некорректная дата scheduled_at")
    scheduled_iso = iso(due_dt)
    msk_iso = due_dt.astimezone(MSK).isoformat()
    date_part = scheduled_iso[:10]
    scheduled_label = due_dt.strftime("%Y-%m-%d %H:%M UTC")
    item_id = str(item.get("id") or "manual")
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
    rubric = str(post.get("rubric") or item.get("rubric") or "")
    visual = str(post.get("visual_format") or item.get("visualFormat") or "")
    slot_kind = kind or ("poll" if rubric == "poll_interactive" or visual == "poll" else "main")
    return {
        "slotKey": f"{date_part}:{item_id}",
        "slot_key": f"{date_part}:{item_id}",
        "label": "Ручной слот",
        "kind": slot_kind,
        "rubric": rubric or item.get("rubric"),
        "scheduledFor": scheduled_iso,
        "scheduled_utc": scheduled_iso,
        "scheduled_msk": msk_iso,
        "scheduledLabel": scheduled_label,
        "scheduled_msk_label": scheduled_label,
    }


# ---------------------------------------------------------------------------
# Cover/video generation & media persistence
# ---------------------------------------------------------------------------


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
    *,
    force_format: Optional[str] = None,
    image_prompt: str = "",
    update_item: bool = True,
) -> Dict[str, Any]:
    """Render PNG/MP4 cover and upload it into the private media vault."""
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
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        post_path = tmp_dir / "post.json"
        config_path = tmp_dir / "config.json"
        post_path.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
        config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
        output_png = tmp_dir / f"{sanitize_id(str(item.get('id') or 'item'))}-{stamp}.png"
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
        png = output_png if output_png.is_file() else tmp_dir / output_png.name
        if mp4.is_file() and mp4.stat().st_size > 0:
            asset_name = f"{sanitize_id(str(item.get('id') or 'item'))}-{stamp}.mp4"
            media = upload_media_file(mp4, "video/mp4", asset_name)
            media["source"] = "ai"
            if update_item:
                item["media"] = media
                item["visualFormat"] = "video_chart"
            return media
        if png.is_file() and png.stat().st_size > 0:
            if force_format == "video_chart":
                raise ControlError("ffmpeg недоступен: не удалось собрать видео-график")
            asset_name = f"{sanitize_id(str(item.get('id') or 'item'))}-{stamp}.png"
            media = upload_media_file(png, "image/png", asset_name)
            media["source"] = "ai"
            if update_item:
                item["media"] = media
                item["visualFormat"] = visual_format if visual_format != "video_chart" else "kpi_card"
            return media
    raise ControlError("cover_generator не создал файл обложки")


def _local_cover_for_publish(
    item: Dict[str, Any],
    config: Dict[str, Any],
    tmp_dir: Path,
) -> Path:
    """Render a temporary local cover for publisher without touching the vault."""
    post = copy.deepcopy(item.get("post") or {})
    post["should_post"] = True
    post["visual_format"] = guess_visual_format(post)
    post_path = tmp_dir / "cover_post.json"
    config_path = tmp_dir / "cover_config.json"
    post_path.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
    config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    output_png = tmp_dir / "cover.png"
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
    if result.returncode != 0 or not output_png.is_file():
        # Fallback: publisher will send plain text when cover is missing.
        return tmp_dir / "missing_cover.png"
    return output_png


def _descriptor_for_publish(item: Dict[str, Any], item_id: str) -> Dict[str, Any]:
    slot = descriptor_from_item(item)
    if slot is not None:
        return slot
    post = item.get("post") if isinstance(item.get("post"), dict) else {}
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
    return slot


def _publish_precheck(
    item: Dict[str, Any],
    state_path: Path,
    config: Dict[str, Any],
    target: str,
) -> Dict[str, Any]:
    """Check idempotency and verifier quality before spawning the publisher."""
    state = state_store.load_state(state_path)
    item_id = str(item.get("id") or "")
    if target == "main":
        for post in state.get("publishedPosts") or []:
            if isinstance(post, dict) and str(post.get("id") or "") == item_id:
                return {"outcome": "already_published", "entry": post, "state": state}
        slot = descriptor_from_item(item) or {}
        slot_key = str(slot.get("slotKey") or item.get("slotKey") or "")
        if slot_key and state_store.is_slot_published(state, slot_key):
            return {
                "outcome": "slot_published",
                "slotKey": slot_key,
                "state": state,
            }
    gate = publish_gate.evaluate(_gate_post_for_item(item), config)
    if not gate.get("ok"):
        return {"outcome": "quality_blocked", "gate": gate, "state": state}
    return {"outcome": "ok", "gate": gate, "state": state}


def publish_item_via_publisher(
    item: Dict[str, Any],
    item_id: str,
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    target: str = "main",
    reason: str = "",
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    post = normalize_post(item.get("post") or {}, item)
    visual = guess_visual_format(post)
    slot = _descriptor_for_publish(item, item_id)
    item_target = target if target in ("main", "test") else "main"
    media = item.get("media") if isinstance(item.get("media"), dict) else {}
    if media:
        post["media"] = dict(media)
    asset_id = str(media.get("asset_id") or media.get("assetId") or "")
    media_type = (
        "video"
        if media.get("type") == "video" or str(media.get("mime") or "").startswith("video/")
        else "image"
    )
    origin = "panel_queue" if item.get("origin") == "queue" or item.get("queuedFrom") else "panel_manual"
    publish_reason = reason or (
        "Опубликовано из очереди панели" if origin == "panel_queue" else "Опубликовано вручную из панели"
    )
    stamp = iso(now or now_utc())
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        post_file = tmp_dir / "post.json"
        candidates_file = tmp_dir / "candidates.json"
        if asset_id or visual in ("plain_text", "poll"):
            cover_path = tmp_dir / "cover.png"
        else:
            cover_path = _local_cover_for_publish(item, config, tmp_dir)
        post_file.write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
        candidates_file.write_text(
            json.dumps({"candidates": [], "newTelegramLastIds": {}}, ensure_ascii=False),
            encoding="utf-8",
        )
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
            str(BOT_DIR / "panel_store.json"),
            "--reason",
            publish_reason,
        ]
        if asset_id:
            cmd.extend(["--asset-id", asset_id, "--media-type", media_type])
        env = {
            "TARGET_CHANNEL": item_target,
            "DRY_RUN": "true"
            if os.environ.get("DRY_RUN", "").strip().lower() == "true"
            else "false",
            "FINAL_POST_ORIGIN": origin,
            "FINAL_POST_ID": item_id,
            "FINAL_PUBLISH_REASON": publish_reason,
            "GITHUB_REPOSITORY": os.environ.get("GITHUB_REPOSITORY") or "AnonimProger/openagent",
            "FINAL_SLOT_KEY": str(slot.get("slotKey") or ""),
            "FINAL_SLOT_LABEL": str(slot.get("label") or ""),
            "FINAL_SLOT_SCHEDULED_MSK": str(slot.get("scheduledFor") or ""),
            "FINAL_SLOT_SCHEDULED_LABEL": str(slot.get("scheduledLabel") or ""),
            "FINAL_SLOT_KIND": str(slot.get("kind") or "main"),
            "FINAL_SLOT_RUBRIC": str(slot.get("rubric") or post.get("rubric") or ""),
        }
        result = _run(cmd, timeout=300, env=env)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip()[-500:]
        raise ControlError(f"Публикация не удалась: {detail or 'publisher error'}")
    if os.environ.get("DRY_RUN", "").strip().lower() == "true":
        return item
    if item_target == "main":
        item["status"] = "published"
        item["publishedAt"] = stamp
        item["statusReason"] = publish_reason
        item["decision_reason"] = publish_reason
        item["postId"] = item_id
        panel_store.record_history(item, "published", publish_reason, stamp)
    else:
        item["status"] = "published"
        item["publishedAt"] = stamp
        item["statusReason"] = "Отправлено в тестовый канал"
        item["decision_reason"] = item["statusReason"]
        panel_store.record_history(item, "published", item["statusReason"], stamp)
    item["updatedAt"] = stamp
    item["lastError"] = None
    item.pop("lastErrorAt", None)
    item["publishAttempts"] = 0
    item.pop("errorType", None)
    item.pop("qualityGate", None)
    return item


# ---------------------------------------------------------------------------
# Actions
# ---------------------------------------------------------------------------


def _find_item(store: Dict[str, Any], item_id: str) -> Dict[str, Any]:
    item = panel_store.find_item(store, item_id)
    if item is None:
        raise ControlError("Пост не найден")
    return item


def _touch(item: Dict[str, Any], status: str, reason: str, now_dt: datetime) -> None:
    stamp = iso(now_dt)
    item["status"] = panel_store.canonical_status(status)
    item["statusReason"] = reason
    item["decision_reason"] = reason
    item["updatedAt"] = stamp
    panel_store.record_history(item, item["status"], reason, stamp)


def _clear_queue_state(item: Dict[str, Any]) -> None:
    for key in ("queueState", "queueReason", "queueDeltaMinutes"):
        item.pop(key, None)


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
    result = _run(
        cmd,
        timeout=600,
        env={"FINAL_SLOT_KIND": slot_kind, "FINAL_SIGNAL_GATE_BYPASS": "1"},
    )
    post = load_json(output, {})
    if result.returncode != 0 or not isinstance(post, dict) or not post:
        detail = (result.stderr or result.stdout or "").strip()[-400:]
        raise ControlError(f"Нейросеть не смогла сгенерировать пост: {detail or 'нет ответа'}")
    if not post.get("should_post", False):
        raise ControlError(f"Пост не сгенерирован: {post.get('skip_reason') or 'генерация отклонена'}")
    if not str(post.get("post_html") or "").strip():
        raise ControlError("Нейросеть вернула пост без текста")
    return post


def _proposal_from_post(
    post: Dict[str, Any],
    *,
    config: Dict[str, Any],
    now_dt: datetime,
    rationale: str,
    item_id: Optional[str] = None,
) -> Dict[str, Any]:
    post = dict(post)
    post["should_post"] = True
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    title = str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl")
    rubric = str(post.get("rubric") or "market_fintech")
    visual = guess_visual_format(post)
    item = panel_store.normalize_item(
        {
            "id": item_id or panel_store.make_item_id("proposal"),
            "status": "proposal",
            "origin": "ai",
            "createdAt": iso(now_dt),
            "updatedAt": iso(now_dt),
            "headline": title,
            "statusReason": rationale,
            "decision_reason": rationale,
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
            "signal_breakdown": post.get("signal_breakdown"),
            "verifier_report": post.get("verifier_report"),
        }
    )
    panel_store.record_history(item, "proposal", rationale, iso(now_dt))
    return item


def action_generate_proposals(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    if str(data.get("action") or "") == "generate_proposal":
        requested = 1
    else:
        try:
            requested = max(1, int(data.get("count") or 2))
        except (TypeError, ValueError):
            requested = 2
    max_proposals = 25
    count = max(1, min(max_proposals, requested))
    model = str(data.get("model") or "").strip()
    rubric = str(data.get("rubric") or "").strip()
    hints = [rubric] if rubric and rubric != "auto" else ["auto", "deep_signal", "market_fintech", "it_hype", "light_irony"]
    created: List[Dict[str, Any]] = []
    errors: List[str] = []
    known_fingerprints = set(panel_store.published_fingerprints(state_store.load_state(state_path)))
    for existing in store.get("items") or []:
        if not isinstance(existing, dict) or existing.get("status") in ("skipped", "failed"):
            continue
        existing_post = existing.get("post") if isinstance(existing.get("post"), dict) else {}
        existing_cover = existing_post.get("cover") if isinstance(existing_post.get("cover"), dict) else {}
        known = str(
            existing_post.get("topic_fingerprint")
            or existing_cover.get("headline")
            or existing.get("headline")
            or ""
        ).strip().lower()
        if known:
            known_fingerprints.add(known)
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        candidates_path = tmp_dir / "candidates.json"
        collect_candidates(config_path, state_path, candidates_path)
        attempts = 0
        hint_index = 0
        max_attempts = count + max(4, count // 4)
        max_attempts = min(max_attempts, count * 2 + 4)
        while len(created) < count and attempts < max_attempts and hint_index < len(hints) + count * 2:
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
            cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
            fingerprint = str(post.get("topic_fingerprint") or cover.get("headline") or "").strip().lower()
            if fingerprint and fingerprint in known_fingerprints:
                errors.append("Тема уже есть в панели или опубликована")
                continue
            item = _proposal_from_post(
                post,
                config=config,
                now_dt=now_dt,
                rationale="Предложение сгенерировано нейросетью по свежим источникам.",
            )
            if fingerprint:
                known_fingerprints.add(fingerprint)
            store.setdefault("items", []).append(item)
            created.append(item)
    if not created:
        raise ControlError(
            "Не удалось получить предложения: " + ("; ".join(errors[-2:]) if errors else "дубли тем")
        )
    result: Dict[str, Any] = {
        "ok": True,
        "items": created,
        "count": len(created),
        "requested": requested,
        "maxCount": max_proposals,
    }
    warnings: List[str] = []
    if requested > 10:
        warnings.append(
            f"Запрошено {requested} предложений — это больше 10, генерация может занять больше времени."
        )
    if requested > max_proposals:
        warnings.append(f"Максимум за один запуск — {max_proposals} предложений.")
    if len(created) > 10:
        warnings.append(f"Создано {len(created)} предложений — проверьте их перед постановкой в очередь.")
    if len(created) < count:
        warnings.append(f"Создано {len(created)} из {count} предложений: часть тем оказалась дублями или недоступна.")
    if warnings:
        result["warnings"] = warnings
        result["warning"] = " ".join(warnings)
    return result


def action_create_manual(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    post_data = data.get("post") if isinstance(data.get("post"), dict) else {}
    raw_text = str(data.get("text") or post_data.get("post_html") or "").strip()
    if not raw_text:
        raise ControlError("Введите текст поста")
    html_text = raw_text if raw_text.lstrip().startswith("<") else plain_text_to_telegram_html(raw_text)
    if len(panel_store.strip_html(html_text)) > 4096:
        raise ControlError("Текст поста длиннее 4096 символов")
    headline = str(data.get("headline") or data.get("title") or "Ручной пост").strip()[:200]
    rubric = str(data.get("rubric") or post_data.get("rubric") or "manual").strip()
    visual = str(data.get("visualFormat") or data.get("visual_format") or "").strip()
    post = normalize_post(
        {
            **post_data,
            "post_html": html_text,
            "rubric": rubric,
            "rubric_label": rubric_label(config, rubric),
            "topic_fingerprint": headline,
            "visual_format": visual or ("plain_text" if not data.get("media") else "kpi_card"),
            "cover": {"headline": headline},
        },
        {"headline": headline},
    )
    item = panel_store.normalize_item(
        {
            "id": panel_store.make_item_id("manual"),
            "status": "draft",
            "origin": "manual",
            "createdAt": iso(now_dt),
            "updatedAt": iso(now_dt),
            "headline": headline,
            "post": post,
            "text": panel_store.strip_html(html_text),
            "textPreview": panel_store.strip_html(html_text)[:400],
            "rubric": rubric,
            "rubricLabel": rubric_label(config, rubric),
            "visualFormat": post["visual_format"],
            "sourceUrls": post.get("source_urls") or [],
            "media": {},
            "statusReason": "Создано вручную в FinAl Studio",
            "decision_reason": "Создано вручную в FinAl Studio",
        }
    )
    media = data.get("media")
    if media:
        stored = store_media_input(media, item["id"])
        if stored:
            item["media"] = stored
    panel_store.record_history(item, "draft", item["decision_reason"], iso(now_dt))
    scheduled_value = scheduled_value_from_data(data)
    target = str(data.get("target") or "").strip().lower()
    queue_requested = bool(
        data.get("slotKey")
        or data.get("autoSchedule")
        or data.get("queue")
        or target in ("queue", "queued")
        or scheduled_value
    )
    if queue_requested:
        slot_key = str(data.get("slotKey") or "").strip() or None
        if scheduled_value and not slot_key:
            post_rubric = str(post.get("rubric") or rubric or "")
            kind = "poll" if post_rubric == "poll_interactive" or post.get("visual_format") == "poll" else "main"
            slot = custom_slot_descriptor(item, scheduled_value, kind=kind)
        else:
            slot = assign_slot(state, store, item, slot_key, now=now_dt)
        apply_slot_to_item(item, slot)
        _touch(item, "queued", "В очереди на " + str(item.get("scheduledLabel") or item.get("slotKey")), now_dt)
    store.setdefault("items", []).append(item)
    return {"ok": True, "item": item}


def action_edit_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    post = normalize_post(item.get("post") or {}, item)
    changed: List[str] = []
    if "headline" in data or "title" in data:
        headline = str(data.get("headline") or data.get("title") or "").strip()[:200]
        if headline:
            cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
            cover = dict(cover)
            cover["headline"] = headline
            post["cover"] = cover
            post["topic_fingerprint"] = headline
            item["headline"] = headline
            changed.append("заголовок")
    text_field = data.get("text") if "text" in data else data.get("post_html")
    if isinstance(text_field, str) and text_field.strip():
        html_text = text_field if text_field.lstrip().startswith("<") else plain_text_to_telegram_html(text_field)
        if len(panel_store.strip_html(html_text)) > 4096:
            raise ControlError("Текст поста длиннее 4096 символов")
        post["post_html"] = html_text
        changed.append("текст")
    if data.get("rubric"):
        post["rubric"] = str(data.get("rubric"))
        post["rubric_label"] = rubric_label(config, str(data.get("rubric")))
        item["rubric"] = post["rubric"]
        item["rubricLabel"] = post["rubric_label"]
        changed.append("рубрика")
    if data.get("visualFormat") or data.get("visual_format"):
        post["visual_format"] = str(data.get("visualFormat") or data.get("visual_format"))
        item["visualFormat"] = post["visual_format"]
        changed.append("формат")
    if data.get("poll") and isinstance(data.get("poll"), dict):
        post["poll"] = data["poll"]
        changed.append("опрос")
    if data.get("media"):
        stored = store_media_input(data.get("media"), str(item.get("id")))
        if stored:
            old = item.get("media") if isinstance(item.get("media"), dict) else {}
            item["media"] = stored
            if old.get("asset_id") and old.get("asset_id") != stored.get("asset_id"):
                cleanup_orphaned_media(store, now_dt)
            changed.append("медиа")
    if "media" in data and data.get("media") in (None, "", {}):
        item["media"] = {}
        changed.append("медиа")
    if any(name in changed for name in ("заголовок", "текст", "рубрика", "опрос")):
        _clear_verification_fields(item, post)
    item["post"] = normalize_post(post, item)
    item["text"] = panel_store.strip_html(item["post"].get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["visualFormat"] = item["post"].get("visual_format")
    item["sourceUrls"] = item["post"].get("source_urls") or []
    reason = "Отредактировано в FinAl Studio" + (": " + ", ".join(changed) if changed else "")
    item["updatedAt"] = iso(now_dt)
    slot_key = str(data.get("slotKey") or "").strip() or None
    scheduled_value = scheduled_value_from_data(data)
    queue_reason = ""
    if slot_key or scheduled_value:
        if scheduled_value and not slot_key:
            post = item.get("post") if isinstance(item.get("post"), dict) else {}
            post_rubric = str(post.get("rubric") or item.get("rubric") or "")
            kind = "poll" if post_rubric == "poll_interactive" or post.get("visual_format") == "poll" else "main"
            slot = custom_slot_descriptor(item, scheduled_value, kind=kind)
        else:
            slot = assign_slot(state, store, item, slot_key, now=now_dt)
        apply_slot_to_item(item, slot)
        _clear_queue_state(item)
        queue_reason = "В очереди на " + str(item.get("scheduledLabel") or item.get("slotKey") or "")
        if item.get("status") in ("proposal", "draft", "skipped", "failed"):
            _touch(item, "queued", queue_reason, now_dt)
        elif item.get("status") == "queued":
            item["statusReason"] = queue_reason
            item["decision_reason"] = queue_reason
            item["updatedAt"] = iso(now_dt)
            panel_store.record_history(item, "queued", queue_reason, iso(now_dt))
    if item.get("status") != "queued" or not queue_reason:
        item["statusReason"] = reason
        item["decision_reason"] = reason
        panel_store.record_history(item, str(item.get("status") or "draft"), reason, iso(now_dt))
    return {"ok": True, "item": item}


def action_ai_edit(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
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
        item["statusReason"] = str(exc)
        panel_store.record_history(item, "error", str(exc), iso(now_dt))
        raise
    edited = normalize_post(edited, item)
    item["post"] = edited
    _sync_verification_fields(item, edited)
    item.pop("qualityGate", None)
    item["headline"] = panel_store.headline_of(edited)
    item["text"] = panel_store.strip_html(edited.get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["rubric"] = edited.get("rubric")
    item["rubricLabel"] = edited.get("rubric_label") or rubric_label(config, str(edited.get("rubric") or ""))
    item["visualFormat"] = edited.get("visual_format")
    item["signalScore"] = edited.get("signal_score", item.get("signalScore"))
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = f"ИИ-доработка: {instruction[:160]}"
    item["decision_reason"] = item["statusReason"]
    item["aiEditedAt"] = iso(now_dt)
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "draft"), item["statusReason"], iso(now_dt))
    return {"ok": True, "item": item}


def action_regenerate_text(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    rubric = str(data.get("rubric") or item.get("rubric") or (item.get("post") or {}).get("rubric") or "auto")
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
    item["post"] = post
    _sync_verification_fields(item, post)
    item.pop("qualityGate", None)
    item["headline"] = panel_store.headline_of(post)
    item["text"] = panel_store.strip_html(post.get("post_html"))
    item["textPreview"] = item["text"][:400]
    item["rubric"] = post.get("rubric")
    item["rubricLabel"] = post.get("rubric_label") or rubric_label(config, str(post.get("rubric") or ""))
    item["visualFormat"] = post.get("visual_format")
    item["signalScore"] = post.get("signal_score")
    item["sourceUrls"] = post.get("source_urls") or []
    item["modelUsed"] = post.get("modelUsed")
    item["signal_breakdown"] = post.get("signal_breakdown")
    item["updatedAt"] = iso(now_dt)
    item["statusReason"] = "Текст перегенерирован нейросетью"
    item["decision_reason"] = item["statusReason"]
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "draft"), item["statusReason"], iso(now_dt))
    return {"ok": True, "item": item}


def action_regenerate_cover(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    store: Dict[str, Any],
    video: bool = False,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if not isinstance(item.get("post"), dict) or not item["post"]:
        raise ControlError("У поста нет данных для генерации медиа")
    image_prompt = str(data.get("image_prompt") or data.get("imagePrompt") or "").strip()
    media = render_cover_media(
        item,
        config,
        force_format="video_chart" if video else str(data.get("format") or "kpi_card"),
        image_prompt=image_prompt,
        update_item=True,
    )
    if isinstance(item.get("post"), dict):
        item["post"]["visual_format"] = (
            "video_chart" if media.get("type") == "video" else item.get("visualFormat") or "kpi_card"
        )
    item["updatedAt"] = iso(now_dt)
    reason = "Видео-график перегенерирован" if media.get("type") == "video" else "Обложка перегенерирована"
    item["statusReason"] = reason
    item["decision_reason"] = reason
    item["lastError"] = None
    panel_store.record_history(item, str(item.get("status") or "draft"), reason, iso(now_dt))
    return {"ok": True, "item": item, "media": media}


def action_queue_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") in ("published", "publishing"):
        raise ControlError("Этот пост уже опубликован или публикуется")
    if item.get("status") == "skipped":
        item["status"] = "draft"
    if item.get("status") == "failed":
        item["status"] = "draft"
    slot_key = str(data.get("slotKey") or "").strip() or None
    scheduled_value = scheduled_value_from_data(data)
    if scheduled_value and not slot_key:
        post = item.get("post") if isinstance(item.get("post"), dict) else {}
        post_rubric = str(post.get("rubric") or item.get("rubric") or "")
        kind = "poll" if post_rubric == "poll_interactive" or post.get("visual_format") == "poll" else "main"
        slot = custom_slot_descriptor(item, scheduled_value, kind=kind)
    else:
        slot = assign_slot(state, store, item, slot_key, now=now_dt)
    apply_slot_to_item(item, slot)
    item["queuedFrom"] = item.get("origin") or "manual"
    reason = "В очереди на " + str(item.get("scheduledLabel") or item.get("slotKey"))
    _touch(item, "queued", reason, now_dt)
    _clear_queue_state(item)
    item["lastError"] = None
    item.pop("lastErrorAt", None)
    item.pop("errorType", None)
    item.pop("qualityGate", None)
    item["publishAttempts"] = 0
    return {"ok": True, "item": item}


def action_unqueue_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    previous = item.get("slotLabel") or item.get("slotKey")
    clear_slot(item)
    item["queuedFrom"] = None
    _clear_queue_state(item)
    reason = "Возвращён в черновики" + (f" (слот {previous})" if previous else "")
    _touch(item, "draft", reason, now_dt)
    return {"ok": True, "item": item}


def action_skip_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    state: Dict[str, Any],
    store: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    reason = str(data.get("reason") or "Отклонено в FinAl Studio").strip() or "Отклонено в FinAl Studio"
    stamp = iso(now_dt)
    _touch(item, "skipped", reason, now_dt)
    _clear_queue_state(item)
    slot = descriptor_from_item(item)
    if slot and not state_store.is_slot_handled(state, slot["slotKey"]):
        state_store.record_slot(
            state,
            slot["slotKey"],
            "skipped",
            reason=reason,
            slot=slot,
            now_iso=stamp,
            origin=str(item.get("origin") or "panel"),
            channel="main",
            post_id=item.get("id"),
            headline=item.get("headline"),
            rubric=item.get("rubric"),
        )
    return {"ok": True, "item": item}


def action_remove_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    store: Dict[str, Any],
) -> Dict[str, Any]:
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") == "published":
        raise ControlError("Нельзя удалить опубликованный пост")
    item_id = item.get("id")
    store["items"] = [entry for entry in store.get("items") or [] if entry is not item and entry.get("id") != item_id]
    return {"ok": True, "removed": item_id}


def action_publish_item(
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store: Dict[str, Any],
    now: Optional[datetime] = None,
    store_path: Optional[Path] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    item = _find_item(store, str(data.get("itemId") or data.get("id") or ""))
    if item.get("status") == "published":
        raise ControlError("Пост уже опубликован")
    dry_run = os.environ.get("DRY_RUN", "").strip().lower() == "true"
    raw_target = str(data.get("channel") or data.get("target") or "main").strip().lower()
    target = raw_target if raw_target in ("main", "test") else "main"
    original_status = str(item.get("status") or "draft")
    original_item = copy.deepcopy(item)
    original_slot_keys = {
        key: item.get(key)
        for key in ("slotKey", "slotLabel", "slotKind", "slotRubric", "scheduledFor", "scheduled_at", "scheduledLabel")
    }

    def _persist_failure() -> None:
        if store_path is not None:
            panel_store.save_store(store_path, store, now_dt)

    if not dry_run:
        precheck = _publish_precheck(item, state_path, config, target)
        outcome = str(precheck.get("outcome") or "ok")
        stamp = iso(now_dt)
        if outcome == "already_published":
            entry = precheck.get("entry") if isinstance(precheck.get("entry"), dict) else {}
            reason = "Пост уже опубликован — синхронизировано с state.json"
            item["status"] = "published"
            item["publishedAt"] = entry.get("publishedAt") or entry.get("date") or stamp
            item["postId"] = item["id"]
            item["statusReason"] = reason
            item["decision_reason"] = reason
            item["lastError"] = None
            item.pop("lastErrorAt", None)
            item["publishAttempts"] = 0
            item.pop("errorType", None)
            item.pop("qualityGate", None)
            item["updatedAt"] = stamp
            _clear_queue_state(item)
            panel_store.record_history(item, "published", reason, stamp)
            panel_store.record_diagnostics(
                store,
                "last_publish",
                {
                    "itemId": item["id"],
                    "ok": True,
                    "status": "already_published",
                    "channel": target,
                    "reason": reason,
                },
                now=now_dt,
                counter="publish_skipped_duplicate",
            )
            _persist_failure()
            return {"ok": True, "item": item, "alreadyPublished": True}
        if outcome == "slot_published":
            reason = (
                f"Слот {precheck.get('slotKey')} уже опубликован другим постом — "
                "публикация заблокирована"
            )
            _touch(item, "skipped", reason, now_dt)
            _clear_queue_state(item)
            item.setdefault("publishAttempts", 0)
            item["lastError"] = reason
            item["errorType"] = "slot_conflict"
            item["lastErrorAt"] = stamp
            item["updatedAt"] = stamp
            panel_store.record_diagnostics(
                store,
                "last_publish_error",
                {
                    "itemId": item["id"],
                    "ok": False,
                    "blocked": True,
                    "errorType": "slot_conflict",
                    "slotKey": precheck.get("slotKey"),
                    "reason": reason,
                    "channel": target,
                },
                now=now_dt,
                counter="publish_blocked",
            )
            _persist_failure()
            raise PublishBlockedError(reason)
        if outcome == "quality_blocked":
            gate = precheck.get("gate") if isinstance(precheck.get("gate"), dict) else {}
            details = "; ".join(
                f"{entry.get('code')}: {entry.get('message')}"
                for entry in (gate.get("errors") or [])[:3]
                if isinstance(entry, dict)
            )
            reason = (
                "Проверка качества не пройдена — публикация заблокирована: "
                + (details or str(gate.get("reason") or "verifier/NLI"))
            )[:600]
            _touch(item, "failed", reason, now_dt)
            _clear_queue_state(item)
            item.setdefault("publishAttempts", 0)
            item["lastError"] = reason
            item["errorType"] = "quality_gate"
            item["qualityGate"] = gate
            item["lastErrorAt"] = stamp
            item["updatedAt"] = stamp
            panel_store.record_diagnostics(
                store,
                "last_publish_error",
                {
                    "itemId": item["id"],
                    "ok": False,
                    "blocked": True,
                    "errorType": "quality_gate",
                    "reason": gate.get("reason") or reason,
                    "errors": gate.get("errors") or [],
                    "channel": target,
                },
                now=now_dt,
                counter="publish_blocked",
            )
            _persist_failure()
            raise PublishBlockedError(reason)

    if not dry_run:
        _touch(item, "publishing", "Запущена публикация из FinAl Studio", now_dt)
    try:
        published = publish_item_via_publisher(
            item,
            str(item["id"]),
            config=config,
            config_path=config_path,
            state_path=state_path,
            target=target,
            reason=str(data.get("reason") or "Опубликовано вручную из панели"),
            now=now_dt,
        )
    except ControlError as exc:
        if dry_run:
            item.clear()
            item.update(original_item)
        else:
            for key in (
                "slotKey",
                "slotLabel",
                "slotKind",
                "slotRubric",
                "scheduledFor",
                "scheduled_at",
                "scheduledLabel",
            ):
                if original_slot_keys.get(key) is None:
                    item.pop(key, None)
                else:
                    item[key] = original_slot_keys[key]
            stamp = iso(now_utc())
            tries = int(item.get("publishAttempts") or 0) + 1
            item["publishAttempts"] = tries
            item["lastError"] = str(exc)
            item["lastErrorAt"] = stamp
            item["updatedAt"] = stamp
            if isinstance(exc, PublishBlockedError):
                item["errorType"] = "publish_blocked"
                _touch(item, "failed", str(exc), now_dt)
                _clear_queue_state(item)
            elif tries >= 3:
                item["errorType"] = "publish_failed"
                _touch(
                    item,
                    "failed",
                    f"Не удалось опубликовать после {tries} попыток: {exc}",
                    now_dt,
                )
                _clear_queue_state(item)
            else:
                item["status"] = panel_store.canonical_status(original_status)
                item["statusReason"] = str(exc)
                item["decision_reason"] = str(exc)
                panel_store.record_history(item, "error", str(exc), stamp)
            panel_store.record_diagnostics(
                store,
                "last_publish_error",
                {
                    "itemId": item.get("id"),
                    "ok": False,
                    "errorType": item.get("errorType") or "publish_failed",
                    "error": str(exc),
                    "attempt": tries,
                    "channel": target,
                },
                now=now_dt,
                counter="publish_errors",
            )
        _persist_failure()
        raise
    if dry_run:
        item.clear()
        item.update(original_item)
        return {"ok": True, "item": item, "dryRun": True}
    _clear_queue_state(published)
    panel_store.record_diagnostics(
        store,
        "last_publish",
        {
            "itemId": published.get("id"),
            "ok": True,
            "status": "published",
            "channel": target,
            "reason": published.get("statusReason") or data.get("reason") or "",
        },
        now=now_dt,
        counter="published" if target == "main" else "published_test",
    )
    return {"ok": True, "item": published}


# ---------------------------------------------------------------------------
# Event resolution, preflight & runner
# ---------------------------------------------------------------------------


def resolve_event(args: argparse.Namespace) -> Tuple[str, Dict[str, Any], str]:
    env_event = os.environ.get("PANEL_EVENT", "").strip()
    event = (getattr(args, "event", "") or "").strip() or env_event
    if not event:
        gh_event = os.environ.get("GITHUB_EVENT_NAME", "").strip()
        if gh_event == "schedule":
            event = "final_panel_tick"
        elif gh_event == "workflow_dispatch":
            event = "final_panel_action"
        elif gh_event == "repository_dispatch":
            event = "final_panel_action"
        else:
            event = "final_panel_action"
    payload: Dict[str, Any] = {}
    raw_payload = (getattr(args, "payload", "") or "").strip() or os.environ.get("PANEL_PAYLOAD", "").strip()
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
    nested = payload.get("payload")
    if isinstance(nested, str) and nested.strip().startswith("{"):
        try:
            parsed_nested = json.loads(nested)
            if isinstance(parsed_nested, dict):
                payload = {**payload, **parsed_nested}
        except json.JSONDecodeError:
            pass
    action = (getattr(args, "action", "") or os.environ.get("PANEL_ACTION", "")).strip()
    if not action:
        action = str(payload.get("action") or "").strip()
    if not action and event in ("final_panel_tick", "action_tick"):
        action = "action_tick"
    # Merge explicit workflow_dispatch inputs / CLI flags into payload.
    for key in ("item_id", "request_id", "target", "channel", "model"):
        raw = payload.get(key)
        cli = getattr(args, key, "") if hasattr(args, key) else ""
        if cli and not raw:
            payload[key] = cli
    if payload.get("item_id") and not payload.get("itemId"):
        payload["itemId"] = payload["item_id"]
    if payload.get("request_id") and not payload.get("requestId"):
        payload["requestId"] = payload["request_id"]
    return event, payload, action


def preflight(event: str, payload: Dict[str, Any], action: str, args: argparse.Namespace) -> Dict[str, Any]:
    action = (action or str(payload.get("action") or "")).strip()
    if action not in ALLOWED_ACTIONS:
        return {"should_run": False, "needs_llm": False, "needs_media": False, "needs_telegram": False, "reason": f"unknown_action:{action}"}
    if action in ("refresh",):
        return {"should_run": False, "needs_llm": False, "needs_media": False, "needs_telegram": False, "reason": "noop_refresh"}
    needs_llm = action in LLM_ACTIONS or action in ("generate_proposal", "generate_proposals")
    needs_media = action in MEDIA_ACTIONS
    needs_telegram = action in ("publish_now", "publish_item", "final_panel_tick", "action_tick")
    return {
        "should_run": True,
        "needs_llm": needs_llm,
        "needs_media": needs_media,
        "needs_telegram": needs_telegram,
        "action": action,
        "event": event,
    }


def write_github_output(path: str, values: Dict[str, Any]) -> None:
    if not path:
        return
    lines = []
    for key, value in values.items():
        if isinstance(value, bool):
            text = "true" if value else "false"
        else:
            text = str(value if value is not None else "")
        text = text.replace("\n", " ")
        lines.append(f"{key}={text}")
    with Path(path).open("a", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")


def classify_queue_items(
    store: Dict[str, Any],
    state: Dict[str, Any],
    now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    """Evaluate every queued panel item with the same rules as planner.py."""
    now_dt = now or now_utc()
    schedule_cache = {
        slot["slot_key"]: slot
        for slot in planner.upcoming_slots(now_dt, days_back=2, days_forward=10)
    }
    rows: List[Dict[str, Any]] = []
    for item in store.get("items") or []:
        if not isinstance(item, dict):
            continue
        if panel_store.canonical_status(item.get("status")) != "queued":
            continue
        evaluation = planner.queue_item_evaluation(
            state,
            item,
            now_dt,
            schedule_cache=schedule_cache,
        )
        rows.append({"item": item, "evaluation": evaluation})
    return rows


def _sorted_due_rows(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    def sort_key(row: Dict[str, Any]):
        evaluation = row.get("evaluation") or {}
        slot = evaluation.get("slot") or {}
        item = row.get("item") or {}
        stamp = (
            slot.get("scheduled_msk")
            or evaluation.get("due_dt")
            or item.get("scheduled_at")
            or item.get("scheduledFor")
            or ""
        )
        parsed = parse_iso(stamp)
        return (
            0 if parsed is not None else 1,
            parsed.timestamp() if parsed is not None else float("inf"),
            str(item.get("createdAt") or ""),
        )

    return sorted(rows, key=sort_key)


def due_queue_items(
    store: Dict[str, Any],
    state: Dict[str, Any],
    now: Optional[datetime] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    now_dt = now or now_utc()
    rows = classify_queue_items(store, state, now_dt)
    due_rows = _sorted_due_rows(
        [row for row in rows if row["evaluation"].get("state") == "due"]
    )
    closed_rows = [
        row
        for row in rows
        if row["evaluation"].get("state") in ("expired", "handled")
    ]
    return (
        [row["item"] for row in due_rows],
        [row["item"] for row in closed_rows],
    )


def action_tick(
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store: Dict[str, Any],
    state: Dict[str, Any],
    now: Optional[datetime] = None,
    store_path: Optional[Path] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    stamp = iso(now_dt)
    rows = classify_queue_items(store, state, now_dt)
    due_rows = _sorted_due_rows(
        [row for row in rows if row["evaluation"].get("state") == "due"]
    )
    expired_rows = [
        row for row in rows if row["evaluation"].get("state") == "expired"
    ]
    handled_rows = [
        row for row in rows if row["evaluation"].get("state") == "handled"
    ]
    waiting_rows = [
        row for row in rows if row["evaluation"].get("state") == "waiting"
    ]
    unknown_rows = [
        row for row in rows if row["evaluation"].get("state") == "unknown_slot"
    ]

    results: List[Dict[str, Any]] = []
    errors: List[str] = []
    blocked_ids: List[str] = []
    closed_ids: List[str] = []
    state_dirty = False

    for row in expired_rows:
        item = row["item"]
        evaluation = row["evaluation"]
        reason = (
            "Слот истёк — окно публикации "
            f"{planner.WINDOW_MINUTES} минут прошло, очередь не опубликована"
        )
        if evaluation.get("delta_minutes") is not None:
            reason += f" (просрочен на {round(abs(float(evaluation['delta_minutes'])))} мин)"
        _touch(item, "skipped", reason, now_dt)
        _clear_queue_state(item)
        closed_ids.append(str(item.get("id")))
        slot = descriptor_from_item(item)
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
            state_dirty = True

    for row in handled_rows:
        item = row["item"]
        evaluation = row["evaluation"]
        reason = (
            f"Слот уже обработан ({str(evaluation.get('reason') or 'handled')}) — "
            "очередь закрыта без публикации"
        )
        _touch(item, "skipped", reason, now_dt)
        _clear_queue_state(item)
        closed_ids.append(str(item.get("id")))

    if state_dirty:
        state_store.save_state(state_path, state)

    for row in waiting_rows:
        item = row["item"]
        evaluation = row["evaluation"]
        delta = evaluation.get("delta_minutes")
        queue_reason = "Ожидает наступления слота"
        if evaluation.get("due_dt"):
            queue_reason += f" ({evaluation.get('due_dt')})"
        if delta is not None:
            queue_reason += f", до слота {round(abs(float(delta)))} мин"
        item["queueState"] = "waiting"
        item["queueReason"] = queue_reason
        if delta is not None:
            item["queueDeltaMinutes"] = delta

    for row in unknown_rows:
        item = row["item"]
        evaluation = row["evaluation"]
        item["queueState"] = "unknown_slot"
        item["queueReason"] = (
            f"Слот {evaluation.get('slot_key') or item.get('slotKey') or '—'} "
            "не найден в окне расписания — назначьте слот или добавьте время"
        )

    for row in due_rows:
        item = row["item"]
        item_id = str(item.get("id"))
        before_tries = int(item.get("publishAttempts") or 0)
        try:
            outcome = action_publish_item(
                {"itemId": item["id"], "reason": "Опубликовано из очереди панели"},
                config=config,
                config_path=config_path,
                state_path=state_path,
                store=store,
                now=now_dt,
                store_path=store_path,
            )
            _clear_queue_state(item)
            results.append(
                {
                    "itemId": item_id,
                    "ok": True,
                    "alreadyPublished": bool(outcome.get("alreadyPublished")),
                }
            )
        except PublishBlockedError as exc:
            errors.append(f"{item_id}: {exc}")
            blocked_ids.append(item_id)
            current = panel_store.find_item(store, item_id)
            if current is not None:
                if panel_store.canonical_status(current.get("status")) == "queued":
                    _touch(current, "failed", str(exc), now_dt)
                    _clear_queue_state(current)
                current["lastError"] = str(exc)
                current["updatedAt"] = iso(now_dt)
        except ControlError as exc:
            errors.append(f"{item_id}: {exc}")
            current = panel_store.find_item(store, item_id)
            if current is not None:
                tries = int(current.get("publishAttempts") or 0)
                if tries <= before_tries:
                    # Fallback for custom/mocked action failures that did not
                    # increment publishAttempts themselves.
                    tries = before_tries + 1
                    current["publishAttempts"] = tries
                    current["lastError"] = str(exc)
                    current["updatedAt"] = iso(now_utc())
                    panel_store.record_history(
                        current,
                        str(current.get("status") or "queued"),
                        str(exc),
                        current["updatedAt"],
                    )
                    if tries >= 3:
                        _touch(
                            current,
                            "failed",
                            f"Не удалось опубликовать после {tries} попыток: {exc}",
                            now_dt,
                        )
                        _clear_queue_state(current)

    waiting_summary = [
        {
            "itemId": row["item"].get("id"),
            "slotKey": row["evaluation"].get("slot_key"),
            "reason": row["evaluation"].get("reason"),
            "deltaMinutes": row["evaluation"].get("delta_minutes"),
            "dueAt": row["evaluation"].get("due_dt"),
        }
        for row in waiting_rows
    ]
    unknown_summary = [
        {
            "itemId": row["item"].get("id"),
            "slotKey": row["evaluation"].get("slot_key") or row["item"].get("slotKey"),
            "reason": row["evaluation"].get("reason"),
        }
        for row in unknown_rows
    ]
    summary = {
        "ok": not errors,
        "published": [entry["itemId"] for entry in results],
        "closed": closed_ids,
        "expired": [row["item"].get("id") for row in expired_rows],
        "handled": [row["item"].get("id") for row in handled_rows],
        "blocked": blocked_ids,
        "waiting": waiting_summary,
        "unknown": unknown_summary,
        "errors": errors[-10:],
        "counts": {
            "due": len(due_rows),
            "published": len(results),
            "closed": len(closed_ids),
            "waiting": len(waiting_rows),
            "unknown": len(unknown_rows),
            "errors": len(errors),
        },
    }
    panel_store.record_diagnostics(
        store, "action_tick", summary, now=now_dt, counter="ticks"
    )
    try:
        fresh_state = state_store.load_state(state_path)
        state_store.record_diagnostic(
            fresh_state, "action_tick", summary, now_iso=stamp, counter="ticks"
        )
        state_store.save_state(state_path, fresh_state)
    except OSError as exc:  # pragma: no cover - diagnostics must not break tick
        log.warning("Could not persist action_tick diagnostics: %s", type(exc).__name__)
    return {
        "ok": not errors,
        "published": results,
        "expired": closed_ids,
        "errors": errors,
        "blocked": blocked_ids,
        "waiting": waiting_summary,
        "unknown": unknown_summary,
        "diagnostics": summary,
    }


def _find_store_item_by_slot(store: Dict[str, Any], slot_key: str) -> Optional[Dict[str, Any]]:
    for item in store.get("items") or []:
        if isinstance(item, dict) and item.get("slotKey") == slot_key:
            return item
    return None


def run_action(
    action: str,
    data: Dict[str, Any],
    *,
    config: Dict[str, Any],
    config_path: Path,
    state_path: Path,
    store_path: Path,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    now_dt = now or now_utc()
    store = panel_store.load_store(store_path)
    state = state_store.load_state(state_path)
    if action == "refresh":
        return {"ok": True, "items": len(store.get("items") or [])}
    if action == "action_tick":
        result = action_tick(
            config=config,
            config_path=config_path,
            state_path=state_path,
            store=store,
            state=state,
            now=now_dt,
            store_path=store_path,
        )
        panel_store.save_store(store_path, store, now_dt)
        return result
    if action in ("generate_proposals", "generate_proposal"):
        if not data.get("action"):
            data = {**data, "action": action}
        result = action_generate_proposals(
            data,
            config=config,
            config_path=config_path,
            state_path=state_path,
            store=store,
            now=now_dt,
        )
    elif action == "create_manual":
        result = action_create_manual(data, config=config, state=state, store=store, now=now_dt)
    elif action == "edit_item":
        result = action_edit_item(data, config=config, state=state, store=store, now=now_dt)
    elif action == "ai_edit":
        result = action_ai_edit(data, config=config, store=store, now=now_dt)
    elif action == "regenerate_text":
        result = action_regenerate_text(
            data,
            config=config,
            config_path=config_path,
            state_path=state_path,
            store=store,
            now=now_dt,
        )
    elif action == "regenerate_cover":
        result = action_regenerate_cover(data, config=config, store=store, video=False, now=now_dt)
    elif action == "regenerate_video":
        result = action_regenerate_cover(data, config=config, store=store, video=True, now=now_dt)
    elif action == "queue_item":
        result = action_queue_item(data, config=config, state=state, store=store, now=now_dt)
    elif action == "unqueue_item":
        result = action_unqueue_item(data, config=config, store=store, now=now_dt)
    elif action == "skip_item":
        result = action_skip_item(data, config=config, state=state, store=store, now=now_dt)
    elif action == "remove_item":
        result = action_remove_item(data, config=config, store=store)
    elif action in ("publish_now", "publish_item"):
        result = action_publish_item(
            data,
            config=config,
            config_path=config_path,
            state_path=state_path,
            store=store,
            now=now_dt,
            store_path=store_path,
        )
    elif action == "update_settings":
        settings = data.get("settings") if isinstance(data.get("settings"), dict) else data
        current = dict(store.get("settings") or {})
        for key in (
            "autopostEnabled",
            "autoPublishMinutes",
            "autoCancelMinutes",
            "highlightThreshold",
            "editor",
            "composer",
            "theme",
        ):
            if key in (settings or {}):
                current[key] = settings[key]
        store["settings"] = current
        result = {"ok": True, "settings": current}
    else:
        raise ControlError(f"Неизвестное действие: {action}")
    panel_store.save_store(store_path, store, now_dt)
    if action not in ("publish_now", "publish_item", "action_tick"):
        state_store.save_state(state_path, state)
    return result


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="FinAl Studio control actions")
    parser.add_argument("--event", default="")
    parser.add_argument("--action", default="")
    parser.add_argument("--item-id", dest="item_id", default="")
    parser.add_argument("--request-id", dest="request_id", default="")
    parser.add_argument("--payload", default="")
    parser.add_argument("--target", default="")
    parser.add_argument("--channel", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--store", default=str(script_dir / "panel_store.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--preflight", action="store_true")
    parser.add_argument("--github-output", default="")
    args = parser.parse_args()

    event, payload, action = resolve_event(args)
    config_path = Path(args.config)
    state_path = Path(args.state)
    store_path = Path(args.store)
    config = load_json(config_path, {})
    if not isinstance(config, dict):
        config = {}

    if args.preflight:
        info = preflight(event, payload, action, args)
        write_github_output(args.github_output, info)
        print(json.dumps(info, ensure_ascii=False))
        return 0

    if not action:
        action = "refresh"
    try:
        result = run_action(
            action,
            payload,
            config=config,
            config_path=config_path,
            state_path=state_path,
            store_path=store_path,
        )
    except PublishBlockedError as exc:
        # A deterministic block (quality gate / already published slot) is a
        # completed processing result, not a transient failure: persist the
        # saved store/state and exit 0 so the workflow commit step still runs.
        log.warning("Publish blocked: %s", exc)
        write_github_output(
            args.github_output, {"result": "blocked", "error": str(exc)}
        )
        print(
            json.dumps(
                {"ok": False, "blocked": True, "error": str(exc)},
                ensure_ascii=False,
            )
        )
        return 0
    except ControlError as exc:
        log.error("%s", exc)
        write_github_output(args.github_output, {"result": "error", "error": str(exc)})
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1
    write_github_output(args.github_output, {"result": "ok" if result.get("ok") else "partial"})
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result.get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main())
