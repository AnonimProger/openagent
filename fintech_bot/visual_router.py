#!/usr/bin/env python3
"""Adaptive visual-format router and animated MP4 chart renderer (stage 3).

Chooses between animated MP4 charts, static chart/KPI PNG cards, plain
text without a cover and native polls, with an anti-monotony rule:
no more than two consecutive posts of the same visual type.
"""

from __future__ import annotations

import logging
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

log = logging.getLogger("fintech.visual_router")

VALID_FORMATS = ("video_chart", "image_chart", "kpi_card", "plain_text", "poll")
FPS = 4
SECONDS = 5
WIDTH = 1200
HEIGHT = 675


def ffmpeg_available() -> bool:
    return shutil.which("ffmpeg") is not None


def _last_formats(state: Optional[Dict[str, Any]]) -> List[str]:
    posts = (state or {}).get("publishedPosts") or []
    formats: List[str] = []
    for post in posts[-4:]:
        fmt = post.get("visualFormat") or post.get("visual_format")
        if not fmt:
            cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
            if cover.get("chart", {}).get("enabled") if isinstance(cover.get("chart"), dict) else False:
                fmt = "image_chart"
            else:
                fmt = "kpi_card"
        formats.append(str(fmt))
    return formats


def _would_be_third(fmt: str, state: Optional[Dict[str, Any]]) -> bool:
    history = _last_formats(state)
    return len(history) >= 2 and history[-1] == fmt and history[-2] == fmt


def pick_series(enrichment: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if not enrichment:
        return None
    series = enrichment.get("series") or []
    for item in series:
        if isinstance(item, dict) and len(item.get("values") or []) >= 3 and len(item.get("labels") or []) == len(item.get("values") or []):
            return item
    return None


def choose_format(
    post: Dict[str, Any],
    state: Optional[Dict[str, Any]] = None,
    config: Optional[Dict[str, Any]] = None,
    enrichment: Optional[Dict[str, Any]] = None,
    now: Optional[datetime] = None,
) -> Tuple[str, str]:
    """Return (format, reason)."""
    rubric = str(post.get("rubric") or "")
    rubric_cfg = ((config or {}).get("visual") or {})
    series = pick_series(enrichment)
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
    has_chart = bool((chart.get("enabled") and len(chart.get("values") or []) >= 3) or series)
    has_kpis = bool(cover.get("kpis"))
    now = now or datetime.now(timezone.utc)

    if rubric in ("poll_interactive", "weekly_digest") or post.get("poll"):
        return ("poll" if rubric == "poll_interactive" or post.get("poll") else "plain_text", "native_poll_or_digest")

    if rubric == "light_irony":
        return "plain_text", "irony_is_always_plain_text"

    requested = str(post.get("visual_format") or "").strip()
    if requested in VALID_FORMATS and requested not in ("plain_text",) and not _would_be_third(requested, state):
        if requested in ("video_chart", "image_chart") and not has_chart:
            requested = ""
        if requested == "kpi_card" and not has_kpis:
            requested = ""
        if requested == "video_chart" and not ffmpeg_available():
            requested = "image_chart"
        if requested:
            return requested, "model_requested"

    if rubric == "deep_signal":
        if series and len(series.get("values") or []) >= 10 and ffmpeg_available() and not _would_be_third("video_chart", state):
            return "video_chart", "deep_signal_with_long_series"
        if has_chart and not _would_be_third("image_chart", state):
            return "image_chart", "deep_signal_with_chart"
        if has_kpis and not _would_be_third("kpi_card", state):
            return "kpi_card", "deep_signal_with_kpis"
        return "plain_text", "deep_signal_fallback_plain"

    if rubric == "market_fintech":
        if series and len(series.get("values") or []) >= 10 and now.weekday() in (1, 3) and ffmpeg_available() and not _would_be_third("video_chart", state):
            return "video_chart", "market_fintech_video_slot"
        if has_chart and not _would_be_third("image_chart", state):
            return "image_chart", "market_has_chart"
        if has_kpis and not _would_be_third("kpi_card", state):
            return "kpi_card", "market_has_kpis"
        return "plain_text", "market_fallback_plain"

    if rubric == "it_hype":
        parity = sum(bytearray(str(post.get("topic_fingerprint") or post.get("cover", {}).get("headline") or "").encode("utf-8"))) % 2
        prefer_plain = parity == 0 or _last_formats(state)[-1:] == ["kpi_card"]
        if prefer_plain and not _would_be_third("plain_text", state):
            return "plain_text", "it_hype_text_rotation"
        if has_kpis and not _would_be_third("kpi_card", state):
            return "kpi_card", "it_hype_kpi_rotation"
        if not _would_be_third("plain_text", state):
            return "plain_text", "it_hype_fallback_plain"
        if has_chart:
            return "image_chart", "it_hype_forced_break"
        return "kpi_card" if has_kpis else "plain_text", "it_hype_relaxed_monotony"

    # unknown rubric fallback
    if has_chart and not _would_be_third("image_chart", state):
        return "image_chart", "fallback_chart"
    if has_kpis and not _would_be_third("kpi_card", state):
        return "kpi_card", "fallback_kpi"
    return "plain_text", "fallback_plain"


def _apply_chart_from_series(post: Dict[str, Any], series: Optional[Dict[str, Any]], config: Dict[str, Any]) -> None:
    """Embed series into cover (full series for video, 3-6 points for static chart)."""
    if not series:
        return
    cover = post.setdefault("cover", {})
    values = [float(v) for v in series.get("values") or []]
    labels = [str(l) for l in series.get("labels") or []]
    if len(values) < 3 or len(labels) != len(values):
        return
    post["market_series"] = {
        "source": series.get("source"),
        "symbol": series.get("symbol"),
        "title": series.get("title"),
        "unit": series.get("unit"),
        "labels": labels,
        "values": values,
    }
    chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
    if chart.get("enabled") and 3 <= len(chart.get("values") or []) <= 6:
        return  # model already supplied a grounded short chart
    # downsample to at most 6 points for static PNG chart
    if len(values) > 6:
        step = (len(values) - 1) / 5
        idx = [round(i * step) for i in range(6)]
        short_labels = [labels[i] for i in idx]
        short_values = [values[i] for i in idx]
    else:
        short_labels, short_values = labels, values
    cover["chart"] = {
        "enabled": True,
        "title": series.get("title") or "",
        "labels": short_labels[:6],
        "values": [round(v, 4) for v in short_values[:6]],
    }


def finalize_visual_format(
    post: Dict[str, Any],
    config: Dict[str, Any],
    state: Optional[Dict[str, Any]] = None,
    enrichment: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    if not post.get("should_post", False):
        post["visual_format"] = "plain_text"
        return post
    series = pick_series(enrichment)
    _apply_chart_from_series(post, series, config)
    fmt, reason = choose_format(post, state, config, enrichment)
    post["visual_format"] = fmt
    post["visual_reason"] = reason
    if fmt == "plain_text":
        # plain text posts must not carry an image anyway
        post["visual_reason"] = reason
    return post


def _theme_colors(config: Dict[str, Any]) -> Dict[str, str]:
    if str(config.get("coverTheme") or "dark") == "light":
        return {"bg": "#FFFFFF", "text": "#14181D", "muted": "#5D646D", "accent": "#D9533F", "grid": "#ECE7DF"}
    return {"bg": "#111418", "text": "#F4F0E8", "muted": "#9AA3AD", "accent": "#D9533F", "grid": "#1D232B"}


def render_video_chart(
    series: Dict[str, Any],
    output_path: Path,
    config: Optional[Dict[str, Any]] = None,
    headline: str = "",
) -> bool:
    """Render a 4-6 second progressive line-chart MP4 via matplotlib+ffmpeg.

    Returns False when matplotlib/ffmpeg are unavailable or rendering fails
    so callers can fall back to a static PNG cover.
    """
    if not ffmpeg_available():
        return False
    values = [float(v) for v in series.get("values") or []]
    labels = [str(l) for l in series.get("labels") or []]
    if len(values) < 3:
        return False
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt  # type: ignore
    except Exception as exc:  # noqa: BLE001
        log.warning("matplotlib unavailable for video: %s", type(exc).__name__)
        return False

    theme = _theme_colors(config or {})
    frames = FPS * SECONDS
    output_path.parent.mkdir(parents=True, exist_ok=True)
    temp_dir = Path(tempfile.mkdtemp(prefix="final_video_"))
    try:
        xs = list(range(len(values)))
        vmin, vmax = min(values), max(values)
        span = (vmax - vmin) or max(abs(vmax) * 0.15, 1.0)
        for frame in range(frames):
            progress = (frame + 1) / frames
            shown = max(2, int(round(progress * len(values))))
            shown = min(shown, len(values))
            fig, ax = plt.subplots(figsize=(WIDTH / 100, HEIGHT / 100), dpi=100)
            fig.patch.set_facecolor(theme["bg"])
            ax.set_facecolor(theme["bg"])
            ax.plot(xs[:shown], values[:shown], color=theme["accent"], linewidth=4, marker="o", markersize=7)
            ax.fill_between(xs[:shown], [vmin - span * 0.1] * shown, values[:shown], color=theme["accent"], alpha=0.14)
            ax.scatter([xs[shown - 1]], [values[shown - 1]], s=110, color=theme["accent"], zorder=5)
            ax.annotate(
                f"{values[shown - 1]:,.2f}".replace(",", " ").rstrip("0").rstrip("."),
                (xs[shown - 1], values[shown - 1]),
                textcoords="offset points",
                xytext=(0, 16),
                ha="center",
                fontsize=20,
                fontweight="bold",
                color=theme["accent"],
            )
            ax.set_xlim(-0.4, len(values) - 0.6)
            ax.set_ylim(vmin - span * 0.12, vmax + span * 0.22)
            tick_idx = sorted(set([0, len(values) // 2, len(values) - 1]))
            ax.set_xticks(tick_idx)
            ax.set_xticklabels([labels[i][:12] if i < len(labels) else str(i) for i in tick_idx], fontsize=13, color=theme["muted"])
            ax.tick_params(axis="x", length=0)
            ax.set_yticks([])
            for spine in ax.spines.values():
                spine.set_visible(False)
            ax.grid(False)
            title = headline or str(series.get("title") or "")
            if title:
                fig.text(0.045, 0.935, title[:70], fontsize=20, fontweight="bold", color=theme["text"])
            fig.text(0.045, 0.055, "FinAl • @StonksFinAl", fontsize=14, color=theme["muted"])
            fig.text(0.955, 0.055, str(series.get("source") or "").upper()[:28], fontsize=13, color=theme["muted"], ha="right")
            frame_path = temp_dir / f"frame_{frame:03d}.png"
            fig.savefig(frame_path, dpi=100, facecolor=theme["bg"])
            plt.close(fig)
        command = [
            "ffmpeg", "-y", "-loglevel", "error",
            "-framerate", str(FPS),
            "-i", str(temp_dir / "frame_%03d.png"),
            "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
            "-movflags", "+faststart",
            str(output_path),
        ]
        completed = subprocess.run(command, capture_output=True, text=True, timeout=120)
        if completed.returncode != 0 or not output_path.is_file():
            log.warning("ffmpeg failed: %s", (completed.stderr or "")[:200])
            return False
        return output_path.stat().st_size > 1024
    except Exception as exc:  # noqa: BLE001
        log.warning("video chart render failed: %s", type(exc).__name__)
        return False
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
