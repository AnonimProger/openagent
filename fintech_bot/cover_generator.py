#!/usr/bin/env python3
"""Generate 1200x675 FinAl cover images (modular card or optional AI photo)."""

from __future__ import annotations

import argparse
import io
import json
import logging
import sys
import tempfile
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

import requests
from PIL import Image, ImageDraw, ImageFont

try:
    import visual_router
except ImportError:  # pragma: no cover
    from fintech_bot import visual_router  # type: ignore

ACCENT = "#D9533F"
WIDTH = 1200
HEIGHT = 675

THEMES = {
    "dark": {
        "bg": "#111418",
        "panel": "#1A1F26",
        "grid": "#1D232B",
        "text": "#F4F0E8",
        "muted": "#9AA3AD",
        "accent": ACCENT,
        "accent_text": "#FFFFFF",
        "footer_line": "#27303A",
    },
    "light": {
        "bg": "#FFFFFF",
        "panel": "#F4F1EC",
        "grid": "#ECE7DF",
        "text": "#14181D",
        "muted": "#5D646D",
        "accent": ACCENT,
        "accent_text": "#FFFFFF",
        "footer_line": "#E2DCD2",
    },
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("fintech.cover")


def find_fonts() -> Tuple[str, str]:
    """Locate Cyrillic-capable Bold and Regular sans-serif fonts."""
    script_dir = Path(__file__).resolve().parent
    assets_dir = script_dir / "assets" / "fonts"

    assets_bold: List[str] = []
    assets_regular: List[str] = []
    if assets_dir.is_dir():
        for path in sorted(assets_dir.iterdir()):
            if path.suffix.lower() not in (".ttf", ".otf"):
                continue
            name = path.name.lower()
            if any(key in name for key in ("bold", "black", "heavy", "semibold")):
                assets_bold.append(str(path))
            else:
                assets_regular.append(str(path))

    linux_bold = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        "/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf",
        "/usr/share/fonts/truetype/ubuntu/Ubuntu-Bold.ttf",
    ]
    linux_regular = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
        "/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf",
        "/usr/share/fonts/truetype/ubuntu/Ubuntu-Regular.ttf",
    ]
    windows_bold = [
        r"C:\Windows\Fonts\segoeuib.ttf",
        r"C:\Windows\Fonts\arialbd.ttf",
        r"C:\Windows\Fonts\calibrib.ttf",
    ]
    windows_regular = [
        r"C:\Windows\Fonts\segoeui.ttf",
        r"C:\Windows\Fonts\arial.ttf",
        r"C:\Windows\Fonts\calibri.ttf",
    ]

    asset_any = sorted(assets_bold + assets_regular)
    if assets_bold or assets_regular:
        bold_path = assets_bold[0] if assets_bold else asset_any[0]
        regular_path = assets_regular[0] if assets_regular else asset_any[0]
    else:
        bold_path = next((p for p in linux_bold + windows_bold if Path(p).is_file()), None)
        regular_path = next(
            (p for p in linux_regular + windows_regular if Path(p).is_file()), None
        )
    if bold_path is None and regular_path is None:
        raise RuntimeError(
            "Cyrillic sans-serif font not found. Put a .ttf font into "
            f"{assets_dir} or install fonts-dejavu-core."
        )
    if bold_path is None:
        bold_path = regular_path
    if regular_path is None:
        regular_path = bold_path
    return str(bold_path), str(regular_path)


def load_font(path: str, size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(path, size=size)


def text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont) -> int:
    if not text:
        return 0
    bbox = draw.textbbox((0, 0), text, font=font)
    return int(bbox[2] - bbox[0])


def wrap_words(
    draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, max_width: int
) -> List[str]:
    words = str(text or "").split()
    if not words:
        return []
    lines: List[str] = []
    current = ""
    for word in words:
        candidate = f"{current} {word}".strip()
        if current and text_width(draw, candidate, font) > max_width:
            lines.append(current)
            current = word
        else:
            current = candidate
    if current:
        lines.append(current)
    return lines


def fit_text_block(
    draw: ImageDraw.ImageDraw,
    text: str,
    font_path: str,
    max_width: int,
    max_lines: int,
    start_size: int,
    min_size: int,
    max_block_height: Optional[int] = None,
) -> Tuple[ImageFont.FreeTypeFont, List[str], int]:
    size = start_size
    last_font = load_font(font_path, size)
    last_lines = wrap_words(draw, text, last_font, max_width)
    while size >= min_size:
        font = load_font(font_path, size)
        lines = wrap_words(draw, text, font, max_width)
        height = int(len(lines) * size * 1.14)
        fits = len(lines) <= max_lines and (
            max_block_height is None or height <= max_block_height
        )
        if fits:
            return font, lines, size
        last_font, last_lines = font, lines
        size -= 2
    font = load_font(font_path, min_size)
    lines = wrap_words(draw, text, font, max_width)
    if len(lines) > max_lines:
        lines = lines[:max_lines]
        last = lines[-1]
        while last and text_width(draw, last + "…", font) > max_width:
            last = last[:-1]
        lines[-1] = last.rstrip() + "…"
    return font, lines, min_size


def rounded_rect(
    draw: ImageDraw.ImageDraw,
    box: Tuple[int, int, int, int],
    radius: int,
    fill: Optional[str] = None,
    outline: Optional[str] = None,
    width: int = 1,
) -> None:
    draw.rounded_rectangle(box, radius=radius, fill=fill, outline=outline, width=width)


def draw_header(
    draw: ImageDraw.ImageDraw,
    theme: Dict[str, str],
    config: Dict[str, Any],
    post: Dict[str, Any],
    bold_path: str,
    regular_path: str,
) -> None:
    brand = str(config.get("brandName") or "FinAl")
    handle = str(config.get("channelHandle") or "@StonksFinAl")
    cover = post.get("cover") or {}
    rubric_label = str(post.get("rubric_label") or "").strip()

    brand_font = load_font(bold_path, 26)
    badge_h = 46
    badge_w = max(104, text_width(draw, brand, brand_font) + 36)
    rounded_rect(draw, (64, 40, 64 + badge_w, 40 + badge_h), 10, fill=theme["accent"])
    draw.text(
        (64 + badge_w // 2, 40 + badge_h // 2),
        brand,
        font=brand_font,
        fill=theme["accent_text"],
        anchor="mm",
    )

    if rubric_label:
        rubric_font = load_font(bold_path, 20)
        rw = text_width(draw, rubric_label, rubric_font) + 32
        rx = 64 + badge_w + 14
        rounded_rect(
            draw,
            (rx, 40, rx + rw, 40 + badge_h),
            10,
            fill=theme["panel"],
            outline=theme["accent"],
            width=2,
        )
        draw.text(
            (rx + rw // 2, 40 + badge_h // 2),
            rubric_label,
            font=rubric_font,
            fill=theme["text"],
            anchor="mm",
        )

    handle_font = load_font(regular_path, 24)
    draw.text(
        (WIDTH - 64, 40 + badge_h // 2),
        handle,
        font=handle_font,
        fill=theme["muted"],
        anchor="rm",
    )


def draw_kpis(
    image: Image.Image,
    draw: ImageDraw.ImageDraw,
    kpis: List[Dict[str, Any]],
    theme: Dict[str, str],
    bold_path: str,
    regular_path: str,
    y: int,
) -> None:
    valid: List[Tuple[str, str]] = []
    for item in kpis or []:
        if not isinstance(item, dict):
            continue
        value = item.get("value")
        label = item.get("label")
        if value is None or label is None:
            continue
        value_s = str(value).strip()
        label_s = str(label).strip()
        if value_s and label_s:
            valid.append((value_s, label_s))
        if len(valid) >= 3:
            break
    if not valid:
        return

    left = 70
    available = WIDTH - left * 2
    gap = 18
    count = len(valid)
    if count == 3:
        card_w = (available - gap * 2) // 3
    elif count == 2:
        card_w = (available - gap) // 2
    else:
        card_w = min(520, available)
    card_h = 142

    for index, (value, label) in enumerate(valid):
        x = left + index * (card_w + gap)
        rounded_rect(draw, (x, y, x + card_w, y + card_h), 14, fill=theme["panel"])
        draw.rounded_rectangle(
            (x, y + 18, x + 6, y + card_h - 18), radius=3, fill=theme["accent"]
        )
        value_font = load_font(bold_path, 42)
        while text_width(draw, value, value_font) > card_w - 44 and value_font.size > 22:
            value_font = load_font(bold_path, value_font.size - 2)
        draw.text((x + 24, y + 22), value, font=value_font, fill=theme["accent"])

        label_font = load_font(regular_path, 20)
        label_lines = wrap_words(draw, label, label_font, card_w - 40)
        if len(label_lines) > 2:
            label_lines = label_lines[:2]
            last = label_lines[-1]
            while last and text_width(draw, last + "…", label_font) > card_w - 40:
                last = last[:-1]
            label_lines[-1] = last.rstrip() + "…"
        line_y = y + 82
        for line in label_lines:
            draw.text((x + 24, line_y), line, font=label_font, fill=theme["muted"])
            line_y += 26


def draw_chart(
    image: Image.Image,
    chart: Dict[str, Any],
    theme: Dict[str, str],
    y: int,
) -> bool:
    labels = chart.get("labels") or []
    values_raw = chart.get("values") or []
    if not (3 <= len(values_raw) <= 6) or len(labels) != len(values_raw):
        return False
    try:
        values = [float(v) for v in values_raw]
    except (TypeError, ValueError):
        return False

    try:
        import matplotlib

        matplotlib.use("Agg")
        from matplotlib.backends.backend_agg import FigureCanvasAgg
        from matplotlib.figure import Figure
    except Exception as exc:  # noqa: BLE001
        log.warning("matplotlib unavailable: %s", type(exc).__name__)
        return False

    chart_width = WIDTH - 140
    chart_height = 150
    fig = Figure(figsize=(chart_width / 100, chart_height / 100), dpi=100)
    FigureCanvasAgg(fig)
    fig.patch.set_alpha(0.0)
    ax = fig.add_axes([0.02, 0.18, 0.96, 0.74])
    ax.patch.set_alpha(0.0)

    xs = list(range(len(values)))
    ax.plot(
        xs,
        values,
        color=theme["accent"],
        linewidth=3.5,
        marker="o",
        markersize=8,
        markerfacecolor=theme["accent"],
        markeredgecolor=theme["bg"],
        markeredgewidth=1.5,
        zorder=3,
    )
    ax.fill_between(xs, values, min(values), color=theme["accent"], alpha=0.12, zorder=1)

    value_min, value_max = min(values), max(values)
    span = value_max - value_min
    pad = span * 0.28 if span > 0 else max(abs(value_max) * 0.2, 1.0)
    ax.set_ylim(value_min - pad, value_max + pad * 1.25)
    ax.set_xlim(-0.35, len(values) - 0.65)

    for x, val in zip(xs, values):
        if abs(val) >= 1000:
            label = f"{val:,.0f}".replace(",", " ")
        elif val == int(val):
            label = str(int(val))
        else:
            label = f"{val:.1f}"
        ax.annotate(
            label,
            (x, val),
            textcoords="offset points",
            xytext=(0, 11),
            ha="center",
            fontsize=15,
            fontweight="bold",
            color=theme["accent"],
        )

    ax.set_xticks(xs)
    short_labels = []
    for label in labels:
        s = str(label)
        short_labels.append(s if len(s) <= 18 else s[:17] + "…")
    ax.set_xticklabels(short_labels, fontsize=14, color=theme["muted"])
    ax.tick_params(axis="x", length=0, pad=4)
    ax.set_yticks([])
    for spine in ax.spines.values():
        spine.set_visible(False)
    ax.grid(False)

    buffer = io.BytesIO()
    fig.savefig(buffer, format="png", transparent=True, dpi=100)
    buffer.seek(0)
    overlay = Image.open(buffer).convert("RGBA")
    if overlay.size != (chart_width, chart_height):
        overlay = overlay.resize((chart_width, chart_height), Image.LANCZOS)
    image.paste(overlay, (70, y), overlay)
    return True


def draw_footer(
    draw: ImageDraw.ImageDraw,
    theme: Dict[str, str],
    config: Dict[str, Any],
    regular_path: str,
) -> None:
    line_y = 606
    draw.line((64, line_y, WIDTH - 64, line_y), fill=theme["footer_line"], width=1)
    tagline = str(config.get("brandTagline") or "FINTECH • РЫНОК • IT")
    date_text = datetime.now().strftime("%d.%m.%Y")
    font = load_font(regular_path, 20)
    draw.text((64, 626), tagline, font=font, fill=theme["muted"], anchor="lm")
    draw.text((WIDTH - 64, 626), date_text, font=font, fill=theme["muted"], anchor="rm")


def render_card(post: Dict[str, Any], config: Dict[str, Any], output_path: Path) -> None:
    theme_name = str(config.get("coverTheme") or "dark")
    theme = THEMES.get(theme_name, THEMES["dark"])
    bold_path, regular_path = find_fonts()

    image = Image.new("RGB", (WIDTH, HEIGHT), theme["bg"])
    draw = ImageDraw.Draw(image)

    for x in range(0, WIDTH, 120):
        draw.line((x, 0, x, HEIGHT), fill=theme["grid"], width=1)
    for y in range(0, HEIGHT, 135):
        draw.line((0, y, WIDTH, y), fill=theme["grid"], width=1)
    draw.rectangle((0, 0, 9, HEIGHT), fill=theme["accent"])

    draw_header(draw, theme, config, post, bold_path, regular_path)

    cover = post.get("cover") or {}
    headline = str(cover.get("headline") or post.get("topic_fingerprint") or "FinAl")
    subheadline = str(cover.get("subheadline") or "")

    content_left = 72
    content_width = WIDTH - content_left * 2

    headline_font, headline_lines, headline_size = fit_text_block(
        draw,
        headline,
        bold_path,
        content_width,
        max_lines=3,
        start_size=68,
        min_size=34,
        max_block_height=200,
    )
    y_cursor = 142
    line_height = int(headline_size * 1.14)
    for line in headline_lines:
        draw.text((content_left, y_cursor), line, font=headline_font, fill=theme["text"])
        y_cursor += line_height

    y_cursor += 12
    if subheadline:
        sub_font, sub_lines, sub_size = fit_text_block(
            draw,
            subheadline,
            regular_path,
            content_width,
            max_lines=2,
            start_size=29,
            min_size=20,
            max_block_height=72,
        )
        sub_line_height = int(sub_size * 1.28)
        for line in sub_lines:
            draw.text((content_left, y_cursor), line, font=sub_font, fill=theme["muted"])
            y_cursor += sub_line_height

    data_y = 444
    chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
    chart_drawn = False
    if chart and chart.get("enabled") is True:
        chart_drawn = draw_chart(image, chart, theme, data_y)
    if not chart_drawn:
        kpis = cover.get("kpis") if isinstance(cover.get("kpis"), list) else []
        draw_kpis(image, draw, kpis, theme, bold_path, regular_path, data_y)

    draw_footer(draw, theme, config, regular_path)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    image.save(output_path, format="PNG")


def render_ai_photo(post: Dict[str, Any], config: Dict[str, Any], output_path: Path) -> bool:
    cover = post.get("cover") or {}
    prompt = str(cover.get("image_prompt_en") or "").strip()
    if not prompt:
        prompt = "minimalist editorial fintech illustration, abstract shapes, no text, no letters"
    url = (
        "https://image.pollinations.ai/prompt/"
        + quote(prompt, safe="")
        + "?width=1200&height=675&nologo=true"
    )
    try:
        response = requests.get(url, timeout=25)
        if response.status_code != 200:
            log.warning("AI cover HTTP %s, falling back to card", response.status_code)
            return False
        photo = Image.open(io.BytesIO(response.content)).convert("RGB")
    except Exception as exc:  # noqa: BLE001
        log.warning("AI cover failed (%s), falling back to card", type(exc).__name__)
        return False

    target_w, target_h = WIDTH, HEIGHT
    source_w, source_h = photo.size
    if source_w <= 0 or source_h <= 0:
        log.warning("AI cover has invalid size, falling back to card")
        return False
    target_ratio = target_w / target_h
    source_ratio = source_w / source_h
    if source_ratio > target_ratio:
        new_w = int(source_h * target_ratio)
        left = (source_w - new_w) // 2
        photo = photo.crop((left, 0, left + new_w, source_h))
    else:
        new_h = int(source_w / target_ratio)
        top = (source_h - new_h) // 2
        photo = photo.crop((0, top, source_w, top + new_h))
    photo = photo.resize((target_w, target_h), Image.LANCZOS)

    base = photo.convert("RGBA")
    gradient = Image.new("RGBA", (1, target_h), (0, 0, 0, 0))
    pixels = gradient.load()
    start_y = 300
    for y in range(target_h):
        alpha = 0 if y < start_y else int(205 * ((y - start_y) / (target_h - start_y)) ** 1.25)
        pixels[0, y] = (8, 10, 13, alpha)
    gradient = gradient.resize((target_w, target_h), Image.BILINEAR)
    base = Image.alpha_composite(base, gradient)
    image = base.convert("RGB")
    draw = ImageDraw.Draw(image)

    bold_path, regular_path = find_fonts()
    brand = str(config.get("brandName") or "FinAl")
    brand_font = load_font(bold_path, 28)
    badge_w = max(104, text_width(draw, brand, brand_font) + 36)
    rounded_rect(draw, (48, 44, 48 + badge_w, 96), 12, fill=ACCENT)
    draw.text(
        (48 + badge_w // 2, 70), brand, font=brand_font, fill="#FFFFFF", anchor="mm"
    )

    handle_font = load_font(regular_path, 24)
    draw.text(
        (WIDTH - 48, 70),
        str(config.get("channelHandle") or "@StonksFinAl"),
        font=handle_font,
        fill="#F4F0E8",
        anchor="rm",
    )

    headline = str(cover.get("headline") or post.get("topic_fingerprint") or "")
    max_width = WIDTH - 96
    font, lines, size = fit_text_block(
        draw,
        headline,
        bold_path,
        max_width,
        max_lines=2,
        start_size=66,
        min_size=34,
        max_block_height=175,
    )
    line_height = int(size * 1.14)
    total_height = line_height * len(lines)
    y_cursor = HEIGHT - 56 - total_height
    for line in lines:
        draw.text(
            (48, y_cursor),
            line,
            font=font,
            fill="#FFFFFF",
            stroke_width=2,
            stroke_fill="#0B0D10",
        )
        y_cursor += line_height

    output_path.parent.mkdir(parents=True, exist_ok=True)
    image.save(output_path, format="PNG")
    return True


def generate_cover(post: Dict[str, Any], config: Dict[str, Any], output_path: Path) -> bool:
    mode = str(config.get("coverMode") or "card").lower()
    if mode == "ai_photo":
        if render_ai_photo(post, config, output_path):
            return True
        log.info("Rendering card fallback")
    render_card(post, config, output_path)
    return True


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Generate FinAl cover PNG")
    parser.add_argument(
        "--post", default=str(Path(tempfile.gettempdir()) / "fintech_post.json")
    )
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument(
        "--output", default=str(Path(tempfile.gettempdir()) / "fintech_cover.png")
    )
    args = parser.parse_args()

    post_path = Path(args.post)
    config_path = Path(args.config)
    output_path = Path(args.output)

    with config_path.open("r", encoding="utf-8") as fh:
        config = json.load(fh)
    with post_path.open("r", encoding="utf-8") as fh:
        post = json.load(fh)

    if not post.get("should_post", False):
        log.info("should_post is false, no cover generated")
        return 0

    visual_format = str(post.get("visual_format") or "").strip()
    if visual_format in ("plain_text", "poll"):
        log.info("visual_format=%s, cover is intentionally not generated", visual_format)
        return 0

    if visual_format == "video_chart":
        series = post.get("market_series") if isinstance(post.get("market_series"), dict) else None
        if not series:
            cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
            chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
            if chart.get("enabled") and len(chart.get("values") or []) >= 3:
                series = {
                    "labels": chart.get("labels"),
                    "values": chart.get("values"),
                    "title": chart.get("title"),
                    "source": "FinAl",
                }
        mp4_path = output_path.with_suffix(".mp4")
        headline = ""
        cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
        headline = str(cover.get("headline") or post.get("topic_fingerprint") or "")
        if series and visual_router.render_video_chart(series, mp4_path, config, headline):
            log.info("Animated video chart saved to %s", mp4_path)
            return 0
        log.warning("MP4 chart unavailable, falling back to static PNG cover")

    generate_cover(post, config, output_path)
    log.info("Cover saved to %s", output_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
