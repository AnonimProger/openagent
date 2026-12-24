#!/usr/bin/env python3
"""Generate a Telegram post for FinAl using OpenRouter/OpenAI-compatible API or OpenCode CLI."""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

ANSI_RE = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
RATE_LIMIT_MARKERS = (
    "free usage limit reached",
    "429",
    "too many requests",
    "rate limit",
    "quota",
)
EXIT_RETRY = 42
OPENCODE_TIMEOUT = 210
OPENAI_TIMEOUT = 120

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("fintech.generate")


def build_redactor():
    secrets = []
    for key in ("TG_BOT_TOKEN", "OPENROUTER_API_KEY", "LLM_API_KEY"):
        value = os.environ.get(key)
        if value:
            secrets.append(value)

    def redact(text: Any) -> str:
        result = str(text)
        for secret in secrets:
            result = result.replace(secret, "***")
        result = re.sub(r"https://api\.telegram\.org/bot[^/\s\"']+", "https://api.telegram.org/bot***", result)
        result = re.sub(r"sk-[A-Za-z0-9_\-]{8,}", "sk-***", result)
        return result

    return redact


def clean_ansi(text: str) -> str:
    return ANSI_RE.sub("", text or "")


def extract_json_object(raw: str) -> Optional[Dict[str, Any]]:
    """Extract the first valid JSON object from noisy model output."""
    if not raw:
        return None
    text = clean_ansi(raw)
    length = len(text)
    for start in range(length):
        if text[start] != "{":
            continue
        depth = 0
        in_string = False
        escaped = False
        for index in range(start, length):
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
                    chunk = text[start : index + 1]
                    try:
                        parsed = json.loads(chunk)
                    except (json.JSONDecodeError, ValueError):
                        break
                    if isinstance(parsed, dict):
                        return parsed
                    break
    return None


def validate_post(data: Any) -> Tuple[bool, str]:
    if not isinstance(data, dict):
        return False, "root is not an object"
    if not isinstance(data.get("should_post"), bool):
        return False, "should_post must be boolean"
    if not data["should_post"]:
        if data.get("skip_reason") is None:
            data["skip_reason"] = "skipped"
        if not isinstance(data.get("skip_reason"), str) or not data["skip_reason"].strip():
            return False, "skip_reason must be non-empty string"
        return True, ""
    rubric = data.get("rubric")
    if rubric not in ("market_fintech", "it_hype", "deep_signal", "light_irony"):
        return False, "invalid rubric"
    if not isinstance(data.get("rubric_label"), str) or not data["rubric_label"].strip():
        return False, "rubric_label must be non-empty string"
    if not isinstance(data.get("topic_fingerprint"), str) or not data["topic_fingerprint"].strip():
        return False, "topic_fingerprint must be non-empty string"
    source_urls = data.get("source_urls")
    if not isinstance(source_urls, list) or not all(isinstance(u, str) for u in source_urls):
        return False, "source_urls must be a list of strings"
    post_html = data.get("post_html")
    if not isinstance(post_html, str) or not post_html.strip():
        return False, "post_html must be non-empty string"
    cover = data.get("cover")
    if not isinstance(cover, dict):
        return False, "cover must be object"
    if not isinstance(cover.get("headline"), str) or not cover["headline"].strip():
        return False, "cover.headline must be non-empty string"
    if not isinstance(cover.get("subheadline", ""), str):
        return False, "cover.subheadline must be string"
    kpis = cover.get("kpis")
    if not isinstance(kpis, list):
        return False, "cover.kpis must be list"
    for kpi in kpis:
        if not isinstance(kpi, dict):
            return False, "cover.kpis item must be object"
        if not isinstance(kpi.get("value"), str) or not isinstance(kpi.get("label"), str):
            return False, "cover.kpis item requires string value and label"
    chart = cover.get("chart")
    if not isinstance(chart, dict):
        return False, "cover.chart must be object"
    if not isinstance(chart.get("enabled"), bool):
        return False, "cover.chart.enabled must be boolean"
    labels = chart.get("labels", [])
    values = chart.get("values", [])
    if not isinstance(labels, list) or not isinstance(values, list):
        return False, "cover.chart labels and values must be lists"
    if chart.get("enabled"):
        if not (3 <= len(values) <= 6) or len(labels) != len(values):
            return False, "enabled chart requires 3-6 matching labels and values"
        for value in values:
            try:
                float(value)
            except (TypeError, ValueError):
                return False, "chart values must be numeric"
    if not isinstance(cover.get("image_prompt_en", ""), str):
        return False, "cover.image_prompt_en must be string"
    return True, ""


def build_prompt(
    editorial: str,
    candidates_payload: Dict[str, Any],
    rubric_hint: str,
    output_path: Path,
) -> str:
    compact_candidates = []
    for item in (candidates_payload.get("candidates") or [])[:35]:
        compact_candidates.append(
            {
                "title": item.get("title", ""),
                "url": item.get("url", ""),
                "source": item.get("source", ""),
                "source_type": item.get("source_type", ""),
                "topic": item.get("topic", ""),
                "published_at": item.get("published_at"),
                "summary": str(item.get("summary", ""))[:300],
            }
        )
    input_data = {
        "rubric_hint": None if rubric_hint in ("", "auto") else rubric_hint,
        "lastRubric": candidates_payload.get("lastRubric"),
        "recentlyPublishedTopics": candidates_payload.get("recentlyPublishedTopics", []),
        "candidates": compact_candidates,
    }
    instructions = (
        "\n\n## Дополнительные технические инструкции\n"
        f"- Целевой файл для JSON: {output_path}\n"
        "- Не редактируй никакие файлы репозитория (включая last_reply.json, state.json, index.html и любые другие).\n"
        "- Разрешено только записать итоговый JSON-объект в целевой файл или вывести его в stdout.\n"
        "- Ответ должен быть ровно одним валидным JSON-объектом без markdown-обёртки и без пояснений.\n"
        f"- Длина post_html от 350 до 920 символов, лимит конфига maxPostChars.\n"
        "\n## Входные данные (JSON)\n"
        + json.dumps(input_data, ensure_ascii=False, indent=2)
    )
    return editorial + instructions


def load_editorial_prompt() -> str:
    path = Path(__file__).resolve().parent / "editorial_prompt.md"
    with path.open("r", encoding="utf-8") as fh:
        return fh.read()


def try_openai_compat(
    prompt: str, config: Dict[str, Any], redact
) -> Tuple[Optional[Dict[str, Any]], Optional[str], str]:
    api_key = os.environ.get("LLM_API_KEY") or os.environ.get("OPENROUTER_API_KEY")
    if not api_key:
        return None, None, "no_api_key"
    base_url = (
        os.environ.get("LLM_BASE_URL") or "https://openrouter.ai/api/v1/chat/completions"
    ).strip()
    if not base_url.lower().startswith("https://"):
        return None, None, "LLM_BASE_URL must use https"
    model = (
        os.environ.get("LLM_MODEL")
        or config.get("openrouterDefaultModel")
        or "deepseek/deepseek-chat-v3-0324:free"
    )
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    if "openrouter.ai" in base_url:
        headers["X-Title"] = "FinAl Autopost"
    payload = {
        "model": model,
        "temperature": 0.5,
        "messages": [
            {
                "role": "system",
                "content": "Ты редактор FinAl. Отвечай строго одним валидным JSON-объектом без markdown и пояснений.",
            },
            {"role": "user", "content": prompt},
        ],
    }
    try:
        response = requests.post(base_url, headers=headers, json=payload, timeout=OPENAI_TIMEOUT)
    except requests.RequestException as exc:
        log.warning("openai_compat: network error (%s)", type(exc).__name__)
        return None, None, "network_error"
    if response.status_code != 200:
        snippet = redact(response.text[:200]).replace("\n", " ")
        log.warning("openai_compat: HTTP %s: %s", response.status_code, snippet)
        return None, None, f"http_{response.status_code}"
    try:
        body = response.json()
        content = body["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError):
        log.warning("openai_compat: invalid response envelope")
        return None, None, "invalid_response"
    if not isinstance(content, str):
        content = json.dumps(content, ensure_ascii=False)
    data = extract_json_object(content)
    if data is None:
        log.warning("openai_compat: no JSON object in response")
        return None, None, "invalid_json"
    ok, err = validate_post(data)
    if not ok:
        log.warning("openai_compat: validation failed: %s", err)
        return None, None, "validation_failed"
    return data, f"{model} (openai_compat)", ""


def run_opencode_model(
    model: str,
    prompt: str,
    output_path: Path,
    standalone: bool,
    redact,
) -> Tuple[Optional[Dict[str, Any]], str]:
    if output_path.exists():
        try:
            output_path.unlink()
        except OSError:
            pass
    opencode_bin = shutil.which("opencode")
    if not opencode_bin:
        return None, "opencode_not_found"
    command = [opencode_bin, "run"]
    if standalone:
        command.append("--standalone")
    command.extend(["-m", model, prompt])
    try:
        completed = subprocess.run(
            command,
            shell=False,
            timeout=OPENCODE_TIMEOUT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.TimeoutExpired:
        return None, "timeout"
    except OSError as exc:
        return None, f"launch_error:{type(exc).__name__}"

    data: Optional[Dict[str, Any]] = None
    if output_path.exists():
        try:
            file_text = output_path.read_text(encoding="utf-8", errors="replace")
            data = extract_json_object(file_text)
        except OSError:
            data = None
    if data is None:
        data = extract_json_object(completed.stdout or "")
    if data is not None:
        ok, err = validate_post(data)
        if ok:
            return data, ""
        reason = f"validation_failed:{err}"
    else:
        reason = "invalid_json"
        combined = ((completed.stdout or "") + "\n" + (completed.stderr or "")).lower()
        for marker in RATE_LIMIT_MARKERS:
            if marker in combined:
                reason = f"rate_limit:{marker}"
                break
        else:
            if completed.returncode != 0:
                reason = f"exit_{completed.returncode}"
    return None, redact(reason)[:200]


def write_output(output_path: Path, data: Dict[str, Any]) -> None:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


def main() -> int:
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Generate FinAl post JSON")
    parser.add_argument(
        "--candidates", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json")
    )
    parser.add_argument(
        "--output", default=str(Path(tempfile.gettempdir()) / "fintech_post.json")
    )
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--model", default=None)
    parser.add_argument("--rubric-hint", default="auto")
    parser.add_argument(
        "--provider", default="auto", choices=("auto", "opencode", "openai_compat")
    )
    parser.add_argument("--standalone", action="store_true")
    args = parser.parse_args()

    output_path = Path(args.output)
    candidates_path = Path(args.candidates)
    config_path = Path(args.config)
    redact = build_redactor()

    with config_path.open("r", encoding="utf-8") as fh:
        config = json.load(fh)

    candidates_payload: Dict[str, Any] = {}
    if candidates_path.exists():
        try:
            with candidates_path.open("r", encoding="utf-8") as fh:
                candidates_payload = json.load(fh)
        except (OSError, json.JSONDecodeError) as exc:
            log.warning("Cannot read candidates: %s", type(exc).__name__)
            candidates_payload = {}

    candidates = candidates_payload.get("candidates") or []
    if not candidates:
        skip = {
            "should_post": False,
            "skip_reason": "no_candidates",
            "modelUsed": None,
        }
        write_output(output_path, skip)
        log.info("No candidates, skipping post")
        return 0

    prompt = build_prompt(
        load_editorial_prompt(),
        candidates_payload,
        args.rubric_hint,
        output_path,
    )

    provider = args.provider
    if provider == "auto":
        if os.environ.get("LLM_API_KEY") or os.environ.get("OPENROUTER_API_KEY"):
            data, model_used, reason = try_openai_compat(prompt, config, redact)
            if data is not None:
                data["modelUsed"] = model_used
                write_output(output_path, data)
                log.info("Generated post via %s", model_used)
                return 0
            log.warning("openai_compat unavailable (%s), falling back to OpenCode", reason)
        provider = "opencode"

    if provider == "openai_compat":
        data, model_used, reason = try_openai_compat(prompt, config, redact)
        if data is None:
            log.error("openai_compat failed: %s", redact(reason)[:200])
            return EXIT_RETRY
        data["modelUsed"] = model_used
        write_output(output_path, data)
        log.info("Generated post via %s", model_used)
        return 0

    primary = args.model
    if not primary or primary.strip().lower() == "auto":
        primary = config.get("defaultModel")
    models: List[str] = []
    for model in [primary] + list(config.get("fallbackModels") or []):
        if model and model not in models:
            models.append(model)

    for model in models:
        log.info("Trying OpenCode model %s", model)
        data, reason = run_opencode_model(
            model, prompt, output_path, args.standalone, redact
        )
        if data is not None:
            data["modelUsed"] = model
            write_output(output_path, data)
            log.info("Generated post via %s", model)
            return 0
        log.warning("Model %s failed: %s", model, reason)

    log.error("All generation models/backends failed")
    return EXIT_RETRY


if __name__ == "__main__":
    sys.exit(main())
