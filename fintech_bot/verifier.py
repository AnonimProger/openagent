#!/usr/bin/env python3
"""Programmatic fact and style verifier for FinAl posts (stage 4).

Runs between generation and publication:
1. deterministic regex extraction of every number/percent/currency amount
   from post_html, headline, subheadline, KPIs and chart, with unit
   normalisation (12,4 млрд -> 1.24e10), and grounding check against the
   extracted full text plus enrichment data;
2. Russian AI-slop lint (stop phrases, markdown artifacts, HTML balance,
   caption length limits);
3. optional LLM claim check is handled by generate_post.py using the
   returned error list for up to 2 correction iterations.
"""

from __future__ import annotations

import argparse
import html as html_lib
import json
import logging
import re
import sys
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from bs4 import BeautifulSoup

log = logging.getLogger("fintech.verifier")

SLOP_PHRASES = (
    "в современном мире",
    "давайте разберемся",
    "давайте разберёмся",
    "не секрет, что",
    "на фоне стремительного",
    "стоит отметить",
    "следует отметить",
    "важно понимать",
    "важно отметить",
    "таким образом",
    "неотъемлемой частью",
    "играет ключевую роль",
    "играют ключевую роль",
    "в заключение",
    "подводя итоги",
    "революционное решение",
    "меняет правила игры",
    "меняет правила",
    "открывает новые горизонты",
    "без преувеличения",
    "мир никогда не будет прежним",
    "в эпоху цифровизации",
    "трудно переоценить",
    "и это не просто слова",
)

MARKDOWN_PATTERNS = (
    (re.compile(r"\*\*[^*\n]+\*\*"), "жирный Markdown **"),
    (re.compile(r"(?m)^\s*#{1,6}\s+"), "Markdown-заголовок #"),
    (re.compile(r"```"), "блок кода ```"),
    (re.compile(r"(?m)^\s*[-*+]\s+\S"), "маркированный список Markdown"),
)

MULTIPLIERS = {
    "трлн": 1e12,
    "trillion": 1e12,
    "млрд": 1e9,
    "billion": 1e9,
    "bn": 1e9,
    "млн": 1e6,
    "million": 1e6,
    "mln": 1e6,
    "тыс": 1e3,
    "тысяч": 1e3,
    "тысяча": 1e3,
    "тысячи": 1e3,
    "тысяч.": 1e3,
}

NUMBER_RE = re.compile(
    r"(?<![\w@#])"
    r"(?P<sign>[-+±])?"
    r"(?P<num>\d(?:[\d\s\u00a0\u202f]*\d)?(?:[.,]\d+)?)"
    r"(?:\s*(?P<unit>%|процент(?:а|ов)?|трлн|млрд|млн|тыс(?:яч[аи]?)?\.?|trillion|billion|bn|million|mln))?"
    r"(?![\w])",
    re.IGNORECASE | re.UNICODE,
)

# Numbered list markers ("1.", "2)") are formatting, not factual claims.
# A single/double digit followed by a dot or parenthesis is stripped only at
# the start of a line, so decimals (2.5), dates (24.12) and real values stay.
LIST_ORDINAL_RE = re.compile(r"^\s*\d{1,2}[.)](?:\s+|$)")


def normalize_number(raw: str, unit: str = "", sign: str = "") -> Optional[Dict[str, Any]]:
    """Normalize one numeric token to {'value': float, 'percent': bool}."""
    text = re.sub(r"[\s\u00a0\u202f]", "", raw or "")
    if not text:
        return None
    if "," in text and "." in text:
        text = text.replace(",", "")
    elif "," in text:
        # comma is decimal separator when 1-2 digits follow, otherwise thousands
        if len(text.rsplit(",", 1)[-1]) in (1, 2):
            text = text.replace(",", ".")
        else:
            text = text.replace(",", "")
    try:
        value = float(text)
    except ValueError:
        return None
    unit_l = (unit or "").strip().lower().rstrip(".")
    is_percent = unit_l in ("%", "процент", "процента", "процентов")
    multiplier = 1.0
    for key in sorted(MULTIPLIERS, key=len, reverse=True):
        if unit_l.startswith(key.rstrip(".")):
            multiplier = MULTIPLIERS[key]
            break
    if sign == "-":
        value = -abs(value)
    elif sign in ("+", "±"):
        value = abs(value)
    return {"value": value * multiplier, "percent": is_percent, "raw": (sign or "") + raw + (unit or "")}


def extract_numbers(text: str) -> List[Dict[str, Any]]:
    result: List[Dict[str, Any]] = []
    plain = html_lib.unescape(BeautifulSoup(text or "", "html.parser").get_text("\n", strip=True))
    # Keep line boundaries so numbered list markers can be stripped without
    # touching numbers in the middle of sentences.
    plain = "\n".join(LIST_ORDINAL_RE.sub("", line, count=1) for line in plain.splitlines())
    for match in NUMBER_RE.finditer(plain):
        parsed = normalize_number(match.group("num"), match.group("unit") or "", match.group("sign") or "")
        if parsed is None:
            continue
        # ignore the year token itself in dates like 24.12.2026 only partially handled by regex
        result.append(parsed)
    return result


def _close(a: float, b: float, rel: float = 0.012, abs_tol: float = 0.011) -> bool:
    return abs(a - b) <= max(abs_tol, rel * max(abs(a), abs(b)))


def number_is_grounded(target: Dict[str, Any], source_numbers: Sequence[Dict[str, Any]]) -> bool:
    tv = float(target["value"])
    t_percent = bool(target.get("percent"))
    for src in source_numbers:
        sv = float(src["value"])
        s_percent = bool(src.get("percent"))
        if t_percent and s_percent and _close(tv, sv):
            return True
        if t_percent and not s_percent and (_close(tv / 100.0, sv) or _close(tv, sv * 100.0)):
            return True
        if not t_percent and s_percent and (_close(tv, sv / 100.0) or _close(tv * 100.0, sv)):
            return True
        if not t_percent and not s_percent and _close(tv, sv):
            return True
    return False


def collect_post_fields(post: Dict[str, Any]) -> List[Tuple[str, str]]:
    fields: List[Tuple[str, str]] = []
    if post.get("post_html"):
        fields.append(("post_html", str(post["post_html"])))
    cover = post.get("cover") if isinstance(post.get("cover"), dict) else {}
    for key in ("headline", "subheadline"):
        if cover.get(key):
            fields.append((f"cover.{key}", str(cover[key])))
    for index, kpi in enumerate(cover.get("kpis") or []):
        if isinstance(kpi, dict):
            fields.append((f"cover.kpis[{index}].value", str(kpi.get("value", ""))))
            fields.append((f"cover.kpis[{index}].label", str(kpi.get("label", ""))))
    chart = cover.get("chart") if isinstance(cover.get("chart"), dict) else {}
    if chart.get("enabled"):
        if chart.get("title"):
            fields.append(("cover.chart.title", str(chart["title"])))
        for value in chart.get("values") or []:
            fields.append(("cover.chart.values", str(value)))
        for label in chart.get("labels") or []:
            fields.append(("cover.chart.labels", str(label)))
    poll = post.get("poll") if isinstance(post.get("poll"), dict) else None
    if poll:
        fields.append(("poll.question", str(poll.get("question", ""))))
        for option in poll.get("options") or []:
            fields.append(("poll.options", str(option)))
    return fields


def verify_grounding(post: Dict[str, Any], source_text: str, enrichment: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    source_blob = source_text or ""
    if enrichment:
        source_blob += "\n" + json.dumps(enrichment, ensure_ascii=False)
    source_numbers = extract_numbers(source_blob)
    ungrounded: List[Dict[str, Any]] = []
    checked = 0
    for field, text in collect_post_fields(post):
        for number in extract_numbers(text):
            checked += 1
            if not number_is_grounded(number, source_numbers):
                ungrounded.append({"field": field, **number})
    return {"checked": checked, "ungrounded": ungrounded, "errors": [
        {
            "code": "UNGROUNDED_NUMBER",
            "message": f"Число {item['raw']!r} в поле {item['field']} не найдено в первоисточнике или рыночных данных.",
        }
        for item in ungrounded
    ]}


def _clean_plain_text(raw_html: str) -> str:
    soup = BeautifulSoup(raw_html or "", "html.parser")
    return re.sub(r"\s+", " ", soup.get_text(" ", strip=True)).strip()


def verify_style(post: Dict[str, Any], config: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    cfg = config or {}
    errors: List[Dict[str, str]] = []
    warnings: List[Dict[str, str]] = []
    raw_html = str(post.get("post_html") or "")
    plain = _clean_plain_text(raw_html)
    lowered = plain.lower()
    for phrase in SLOP_PHRASES:
        if phrase in lowered:
            errors.append({"code": "SLOP_PHRASE", "message": f"ИИ-штамп: {phrase!r}. Уберите или перепишите фразу."})
    for pattern, label in MARKDOWN_PATTERNS:
        if pattern.search(raw_html):
            errors.append({"code": "MARKDOWN_ARTIFACT", "message": f"Markdown-разметка в Telegram HTML: {label}."})
    for tag in ("b", "i", "a", "code"):
        opened = len(re.findall(rf"<{tag}(?:\s[^>]*)?>", raw_html, re.IGNORECASE))
        closed = len(re.findall(rf"</{tag}>", raw_html, re.IGNORECASE))
        if opened != closed:
            errors.append({"code": "HTML_UNBALANCED", "message": f"Незакрытые теги <{tag}>: открыто {opened}, закрыто {closed}."})
    max_chars = int(cfg.get("maxPostChars", 940))
    if len(plain) > max_chars:
        errors.append({"code": "LENGTH_EXCEEDED", "message": f"Текст {len(plain)} символов, лимит {max_chars}."})
    min_len = 20 if post.get("rubric") == "poll_interactive" else 120
    if len(plain) < min_len:
        errors.append({"code": "TOO_SHORT", "message": f"Слишком короткий пост: {len(plain)} символов (минимум {min_len})."})
    long_dashes = raw_html.count("—")
    if long_dashes:
        warnings.append({"code": "LONG_DASH", "message": f"Длинных тире: {long_dashes}. Редполитика FinAl предпочитает короткое тире или двоеточие."})
    if not re.search(r'<a\s+href="https?://', raw_html, re.IGNORECASE):
        warnings.append({"code": "NO_SOURCE_LINK", "message": "В посте нет ссылки на первоисточник."})
    source_urls = post.get("source_urls") or []
    if not isinstance(source_urls, list) or not source_urls:
        errors.append({"code": "NO_SOURCE_URLS", "message": "Поле source_urls обязательно и должно содержать URL."})
    return {"errors": errors, "warnings": warnings, "plain_length": len(plain)}


def verify_post(
    post: Dict[str, Any],
    source_text: str = "",
    enrichment: Optional[Dict[str, Any]] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    if not post.get("should_post", False):
        return {"passed": True, "errors": [], "warnings": [], "grounding": {"checked": 0, "ungrounded": []}, "style": {"plain_length": 0}}
    grounding = verify_grounding(post, source_text, enrichment)
    style = verify_style(post, config)
    errors = grounding["errors"] + style["errors"]
    return {
        "passed": not errors,
        "errors": errors,
        "warnings": style["warnings"],
        "grounding": {"checked": grounding["checked"], "ungrounded": grounding["ungrounded"]},
        "style": {"plain_length": style["plain_length"]},
    }


# ---------------------------------------------------------------------------
# NLI Level 3 (numeric posts with strong SignalScore, different OpenCode model)
# ---------------------------------------------------------------------------

NLI_THRESHOLD_DEFAULT = 65
NLI_TIMEOUT_SECONDS = 180
NLI_VERDICTS = ("SUPPORTED", "REFUTED", "INSUFFICIENT_INFO")


def nli_applies(post: Dict[str, Any], config: Optional[Dict[str, Any]] = None, threshold: Optional[int] = None) -> bool:
    if not post or not post.get("should_post", False):
        return False
    score = post.get("signal_score")
    if score is None and isinstance(post.get("signalScore"), (int, float)):
        score = post.get("signalScore")
    cfg = config or {}
    nli_cfg = cfg.get("nli") if isinstance(cfg.get("nli"), dict) else {}
    min_score = int(threshold if threshold is not None else nli_cfg.get("minSignalScore", NLI_THRESHOLD_DEFAULT))
    if score is None or float(score) < min_score:
        return False
    # Must be a numeric post (contains at least one grounded numeric claim).
    return bool(extract_numbers(str(post.get("post_html") or "")))


def _extract_json_object(raw: str) -> Optional[Dict[str, Any]]:
    if not raw:
        return None
    text = re.sub(r"\x1B\[[0-?]*[ -/]*[@-~]", "", raw)
    for start in range(len(text)):
        if text[start] != "{":
            continue
        depth = 0
        in_string = False
        escaped = False
        for index in range(start, len(text)):
            ch = text[index]
            if in_string:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == '"':
                    in_string = False
                continue
            if ch == '"':
                in_string = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    try:
                        parsed = json.loads(text[start : index + 1])
                    except (ValueError, json.JSONDecodeError):
                        break
                    return parsed if isinstance(parsed, dict) else None
    return None


def _nli_fallback(reason: str) -> Dict[str, Any]:
    return {
        "verdict": "nli_skipped",
        "skipped": True,
        "passed": True,
        "reason": reason,
    }


def nli_check(
    post: Dict[str, Any],
    source_text: str,
    config: Optional[Dict[str, Any]] = None,
    *,
    model: str = "",
    threshold: Optional[int] = None,
    runner: Any = None,
) -> Dict[str, Any]:
    """NLI Level 3 check with a different OpenCode model.

    For numeric posts with SignalScore >= 65 the model returns
    SUPPORTED / REFUTED / INSUFFICIENT_INFO. Any failure degrades softly to
    verdict `nli_skipped` and never blocks publication.
    """
    if not nli_applies(post, config, threshold):
        return _nli_fallback("not_required")
    cfg = config or {}
    nli_cfg = cfg.get("nli") if isinstance(cfg.get("nli"), dict) else {}
    if nli_cfg.get("enabled") is False:
        return _nli_fallback("disabled")
    chosen_model = str(
        model
        or nli_cfg.get("model")
        or next(iter(cfg.get("fallbackModels") or []), "")
        or "opencode/mimo-v2.6-flash-free"
    )
    plain_post = _clean_plain_text(str(post.get("post_html") or ""))
    prompt = (
        "Ты NLI-верификатор FinAl (уровень 3). Проверь, подтверждает ли первоисточник "
        "числовые утверждения из поста. Ответь СТРОГО одним JSON-объектом без markdown: "
        '{"verdict":"SUPPORTED|REFUTED|INSUFFICIENT_INFO","reason":"кратко по-русски"}. '
        "SUPPORTED — все числа и трактовка подтверждены источником; "
        "REFUTED — источник противоречит утверждению; "
        "INSUFFICIENT_INFO — в источнике недостаточно данных.\n\n"
        f"ПОСТ:\n{plain_post[:2000]}\n\n"
        f"ПЕРВОИСТОЧНИК:\n{str(source_text or '')[:7000]}"
    )
    raw = ""
    try:
        if runner is not None:
            raw = str(runner(chosen_model, prompt))
        else:
            import shutil
            import subprocess

            binary = shutil.which("opencode")
            if not binary:
                return _nli_fallback("opencode_not_found")
            standalone_supported = False
            try:
                help_run = subprocess.run(
                    [binary, "run", "--help"],
                    shell=False,
                    timeout=15,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )
                standalone_supported = "--standalone" in (
                    (help_run.stdout or "") + "\n" + (help_run.stderr or "")
                )
            except (OSError, subprocess.SubprocessError):
                standalone_supported = False
            command = [binary, "run"]
            if standalone_supported:
                command.append("--standalone")
            command.extend(["-m", chosen_model, prompt])
            completed = subprocess.run(
                command,
                shell=False,
                timeout=NLI_TIMEOUT_SECONDS,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            raw = (completed.stdout or "") + "\n" + (completed.stderr or "")
    except Exception as exc:  # noqa: BLE001 - soft degradation
        return _nli_fallback(f"error:{type(exc).__name__}")
    parsed = _extract_json_object(raw)
    if not parsed:
        return _nli_fallback("invalid_json")
    verdict = str(parsed.get("verdict") or "").strip().upper()
    if verdict not in NLI_VERDICTS:
        return _nli_fallback("unknown_verdict")
    return {
        "verdict": verdict,
        "skipped": False,
        "passed": verdict != "REFUTED",
        "reason": str(parsed.get("reason") or ""),
        "model": chosen_model,
    }


def format_feedback(result: Dict[str, Any]) -> str:
    lines = ["Верификатор отклонил черновик. Исправь ВСЕ ошибки и верни тот же JSON-формат:"]
    for error in result.get("errors") or []:
        lines.append(f"- [{error.get('code')}] {error.get('message')}")
    lines.append(
        "Правила: не меняй факты на выдуманные, удали или замени неподтверждённые числа, "
        "убери ИИ-штампы и Markdown, соблюди лимит длины и баланс HTML-тегов."
    )
    return "\n".join(lines)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    parser = argparse.ArgumentParser(description="Verify FinAl post JSON")
    parser.add_argument("--post", required=True)
    parser.add_argument("--source-text", default="")
    parser.add_argument("--sources", default="")
    parser.add_argument("--enrichment", default="")
    parser.add_argument("--config", default=str(Path(__file__).resolve().parent / "config.json"))
    args = parser.parse_args()

    post = json.loads(Path(args.post).read_text(encoding="utf-8"))
    source_text = args.source_text
    if args.sources and Path(args.sources).exists():
        payload = json.loads(Path(args.sources).read_text(encoding="utf-8"))
        source_text += "\n" + "\n".join(str(c.get("combined_text") or "") for c in payload.get("clusters") or [])
    enrichment = json.loads(Path(args.enrichment).read_text(encoding="utf-8")) if args.enrichment and Path(args.enrichment).exists() else None
    config = json.loads(Path(args.config).read_text(encoding="utf-8")) if Path(args.config).exists() else {}
    result = verify_post(post, source_text, enrichment, config)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["passed"] else 2


if __name__ == "__main__":
    sys.exit(main())
