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

try:
    import enricher
    import extractor
    import verifier
    import visual_router
except ImportError:  # pragma: no cover
    from fintech_bot import enricher, extractor, verifier, visual_router  # type: ignore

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
    if rubric not in (
        "market_fintech",
        "it_hype",
        "deep_signal",
        "light_irony",
        "poll_interactive",
        "weekly_digest",
    ):
        return False, "invalid rubric"
    if rubric in ("poll_interactive", "weekly_digest"):
        defaults = {"poll_interactive": ("ОПРОС", "опрос недели FinAl"), "weekly_digest": ("ДАЙДЖЕСТ", "дайджест недели FinAl")}
        default_label, default_topic = defaults[rubric]
        if not isinstance(data.get("rubric_label"), str) or not data["rubric_label"].strip():
            data["rubric_label"] = default_label
        if not isinstance(data.get("topic_fingerprint"), str) or not data["topic_fingerprint"].strip():
            data["topic_fingerprint"] = default_topic
        if data.get("source_urls") is None:
            data["source_urls"] = []
        if data.get("post_html") is None:
            data["post_html"] = data["topic_fingerprint"]
        if data.get("skip_reason") is None:
            data["skip_reason"] = None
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
    if cover is None and rubric in ("poll_interactive", "weekly_digest"):
        cover = {
            "headline": str(data.get("topic_fingerprint") or "FinAl")[:80],
            "subheadline": "",
            "kpis": [],
            "chart": {"enabled": False, "title": "", "labels": [], "values": []},
            "image_prompt_en": "",
        }
        data["cover"] = cover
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


def normalize_special_rubrics(
    data: Dict[str, Any], candidates_payload: Dict[str, Any]
) -> Dict[str, Any]:
    """Guarantee usable poll/digest payloads even if the LLM omitted details."""
    if not data.get("should_post"):
        return data
    rubric = data.get("rubric")
    if rubric == "poll_interactive":
        raw_poll = data.get("poll") if isinstance(data.get("poll"), dict) else {}
        raw_options = raw_poll.get("options") or []
        options: List[str] = []
        for option in raw_options if isinstance(raw_options, list) else []:
            text = option.get("text") if isinstance(option, dict) else option
            text = re.sub(r"<[^>]+>", "", str(text or "")).strip()
            if text and text not in options:
                options.append(text[:100])
            if len(options) >= 6:
                break
        topic = str(
            data.get("topic_fingerprint")
            or (candidates_payload.get("candidates") or [{}])[0].get("title")
            or "повестка FinAl"
        ).strip()
        question = re.sub(r"<[^>]+>", "", str(raw_poll.get("question") or "")).strip()
        if not question:
            question = f"Как {topic} повлияет на рынок сильнее?"
        if len(options) < 2:
            options = [
                "Рост выручки и маржи",
                "Рост издержек и CapEx",
                "Регуляторные ограничения",
                "Пока неясно, нужны данные",
            ]
        open_period = raw_poll.get("open_period")
        if not isinstance(open_period, int) or not (5 <= open_period <= 2592000):
            open_period = 86400
        data["poll"] = {
            "question": question[:300],
            "options": options[:12],
            "is_anonymous": True,
            "allows_multiple_answers": bool(raw_poll.get("allows_multiple_answers", False)),
            "hide_results_until_closes": bool(raw_poll.get("hide_results_until_closes", True)),
            "open_period": open_period,
        }
        data["visual_format"] = "poll"
    elif rubric == "weekly_digest":
        data["rubric_label"] = "ДАЙДЖЕСТ"
        data["visual_format"] = "plain_text"
    if rubric in ("poll_interactive", "weekly_digest"):
        existing_urls = data.get("source_urls")
        if not isinstance(existing_urls, list) or not existing_urls:
            urls: List[str] = []
            for cluster in candidates_payload.get("clusters") or []:
                for url in cluster.get("urls") or []:
                    if isinstance(url, str) and url.startswith(("http://", "https://")) and url not in urls:
                        urls.append(url)
            for candidate in candidates_payload.get("candidates") or []:
                url = candidate.get("url")
                if isinstance(url, str) and url.startswith(("http://", "https://")) and url not in urls:
                    urls.append(url)
            data["source_urls"] = urls[:5]
    return data


def _compact_model_input(candidates_payload: Dict[str, Any]) -> Dict[str, Any]:
    """Project candidates/clusters to the exact view passed to the model."""
    payload = candidates_payload if isinstance(candidates_payload, dict) else {}
    compact_candidates = []
    for item in (payload.get("candidates") or [])[:35]:
        if not isinstance(item, dict):
            continue
        compact_candidates.append(
            {
                "title": item.get("title", ""),
                "url": item.get("url", ""),
                "source": item.get("source", ""),
                "source_type": item.get("source_type", ""),
                "topic": item.get("topic", ""),
                "published_at": item.get("published_at"),
                "summary": str(item.get("summary", ""))[:300],
                "signal_score": item.get("signal_score"),
                "cluster_id": item.get("cluster_id"),
            }
        )
    compact_clusters = []
    for cluster in (payload.get("clusters") or [])[:5]:
        if not isinstance(cluster, dict):
            continue
        compact_clusters.append(
            {
                "cluster_id": cluster.get("cluster_id"),
                "title": cluster.get("title"),
                "topic": cluster.get("topic"),
                "entities": cluster.get("entities"),
                "sources": cluster.get("sources"),
                "source_count": cluster.get("source_count"),
                "urls": cluster.get("urls"),
                "signal_score": cluster.get("signal_score"),
                "signal": cluster.get("signal"),
                "summary": str(cluster.get("summary") or "")[:400],
            }
        )
    return {
        "lastRubric": payload.get("lastRubric"),
        "recentlyPublishedTopics": payload.get("recentlyPublishedTopics", []),
        "maxSignalScore": payload.get("maxSignalScore"),
        "candidates": compact_candidates,
        "clusters": compact_clusters,
    }


def build_grounding_source(candidates_payload: Dict[str, Any], source_text: str = "") -> str:
    """All numeric inputs the model is allowed to use for grounding.

    The prompt explicitly allows numbers from candidates, clusters and
    sourceFullText/marketData. Verification must check against the same set,
    otherwise a valid digest or post using a candidate's number is rejected.
    """
    compact = _compact_model_input(candidates_payload)
    parts = [str(source_text or "")]
    if compact["candidates"] or compact["clusters"]:
        parts.append(json.dumps(compact, ensure_ascii=False))
    return "\n".join(part for part in parts if part)


def build_prompt(
    editorial: str,
    candidates_payload: Dict[str, Any],
    rubric_hint: str,
    output_path: Path,
    extra_context: Optional[Dict[str, Any]] = None,
) -> str:
    input_data = {
        "rubric_hint": None if rubric_hint in ("", "auto") else rubric_hint,
        **_compact_model_input(candidates_payload),
    }
    if extra_context:
        input_data["sourceFullText"] = extra_context.get("source_fulltext", "")
        input_data["marketData"] = extra_context.get("enrichment", {})
        input_data["visualHistory"] = extra_context.get("recent_visual_formats", [])
    instructions = (
        "\n\n## Дополнительные технические инструкции\n"
        f"- Целевой файл для JSON: {output_path}\n"
        "- Не редактируй никакие файлы репозитория (включая last_reply.json, state.json, index.html и любые другие).\n"
        "- Разрешено только записать итоговый JSON-объект в целевой файл или вывести его в stdout.\n"
        "- Ответ должен быть ровно одним валидным JSON-объектом без markdown-обёртки и без пояснений.\n"
        f"- Длина post_html от 350 до 920 символов, лимит конфига maxPostChars.\n"
        "- Используй только числа из sourceFullText, candidates или marketData: любое число будет программно сверено с первоисточником.\n"
        "- Если в marketData есть ряд (series) с 3+ точками, заполни cover.chart (3-6 точек) по реальным значениям ряда и укажи источник в тексте.\n"
        "- Никаких Markdown-артефактов (** , ### , ```), только Telegram HTML (<b>, <i>, <a href>, <code>).\n"
        "\n## Входные данные (JSON)\n"
        + json.dumps(input_data, ensure_ascii=False, indent=2)
    )
    return editorial + instructions


def load_editorial_prompt() -> str:
    path = Path(__file__).resolve().parent / "editorial_prompt.md"
    with path.open("r", encoding="utf-8") as fh:
        return fh.read()


def _openai_compat_providers(config: Dict[str, Any]) -> List[Dict[str, str]]:
    """Optional OpenAI-compatible providers (used only when OpenCode is unavailable)."""
    providers: List[Dict[str, str]] = []
    zai = os.environ.get("ZAI_API_KEY", "").strip()
    if zai:
        providers.append(
            {
                "name": "zai",
                "base_url": os.environ.get("ZAI_BASE_URL")
                or "https://api.z.ai/api/paas/v4/chat/completions",
                "api_key": zai,
                "model": os.environ.get("ZAI_MODEL") or "glm-4.5-flash",
            }
        )
    gemini = os.environ.get("GEMINI_API_KEY", "").strip()
    if gemini:
        providers.append(
            {
                "name": "gemini",
                "base_url": os.environ.get("GEMINI_BASE_URL")
                or "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                "api_key": gemini,
                "model": os.environ.get("GEMINI_MODEL") or "gemini-2.0-flash",
            }
        )
    groq = os.environ.get("GROQ_API_KEY", "").strip()
    if groq:
        providers.append(
            {
                "name": "groq",
                "base_url": os.environ.get("GROQ_BASE_URL")
                or "https://api.groq.com/openai/v1/chat/completions",
                "api_key": groq,
                "model": os.environ.get("GROQ_MODEL") or "llama-3.3-70b-versatile",
            }
        )
    openrouter = os.environ.get("OPENROUTER_API_KEY", "").strip()
    if openrouter:
        providers.append(
            {
                "name": "openrouter",
                "base_url": os.environ.get("LLM_BASE_URL")
                or "https://openrouter.ai/api/v1/chat/completions",
                "api_key": openrouter,
                "model": os.environ.get("LLM_MODEL")
                or config.get("openrouterDefaultModel")
                or "deepseek/deepseek-chat-v3-0324:free",
            }
        )
    llm_key = os.environ.get("LLM_API_KEY", "").strip()
    if llm_key:
        providers.append(
            {
                "name": "custom",
                "base_url": os.environ.get("LLM_BASE_URL")
                or "https://api.openai.com/v1/chat/completions",
                "api_key": llm_key,
                "model": os.environ.get("LLM_MODEL") or "gpt-4o-mini",
            }
        )
    return providers


def try_openai_compat(
    prompt: str, config: Dict[str, Any], redact
) -> Tuple[Optional[Dict[str, Any]], Optional[str], str]:
    providers = _openai_compat_providers(config)
    if not providers:
        return None, None, "no_api_key"
    last_reason = "no_provider"
    for provider in providers:
        base_url = str(provider["base_url"]).strip()
        model = str(provider["model"])
        if not base_url.lower().startswith("https://"):
            last_reason = "LLM_BASE_URL must use https"
            continue
        headers = {
            "Authorization": f"Bearer {provider['api_key']}",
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
            log.warning("%s: network error (%s)", provider["name"], type(exc).__name__)
            last_reason = "network_error"
            continue
        if response.status_code != 200:
            snippet = redact(response.text[:200]).replace("\n", " ")
            log.warning("%s: HTTP %s: %s", provider["name"], response.status_code, snippet)
            last_reason = f"http_{response.status_code}"
            continue
        try:
            body = response.json()
            content = body["choices"][0]["message"]["content"]
        except (ValueError, KeyError, IndexError, TypeError):
            log.warning("%s: invalid response envelope", provider["name"])
            last_reason = "invalid_response"
            continue
        if not isinstance(content, str):
            content = json.dumps(content, ensure_ascii=False)
        data = extract_json_object(content)
        if data is None:
            log.warning("%s: no JSON object in response", provider["name"])
            last_reason = "invalid_json"
            continue
        ok, err = validate_post(data)
        if not ok:
            log.warning("%s: validation failed: %s", provider["name"], err)
            last_reason = "validation_failed"
            continue
        return data, f"{model} (openai_compat:{provider['name']})", ""
    return None, None, last_reason


_OPENCODE_STANDALONE_SUPPORT: Dict[str, bool] = {}


def opencode_supports_standalone(opencode_bin: str) -> bool:
    cached = _OPENCODE_STANDALONE_SUPPORT.get(opencode_bin)
    if cached is not None:
        return cached
    supported = False
    try:
        help_run = subprocess.run(
            [opencode_bin, "run", "--help"],
            shell=False,
            timeout=15,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        supported = "--standalone" in ((help_run.stdout or "") + "\n" + (help_run.stderr or ""))
    except (OSError, subprocess.SubprocessError):
        supported = False
    _OPENCODE_STANDALONE_SUPPORT[opencode_bin] = supported
    return supported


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
    if standalone and opencode_supports_standalone(opencode_bin):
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


def build_live_context(
    candidates_payload: Dict[str, Any], config: Dict[str, Any], state: Dict[str, Any], online: bool = True
) -> Tuple[Dict[str, Any], str, Optional[Dict[str, Any]]]:
    """Extract full text for top clusters and fetch live market series.

    Returns (extra_context, source_text, enrichment). Never raises.
    """
    clusters = candidates_payload.get("clusters") or []
    ranked = sorted(clusters, key=lambda c: int(c.get("signal_score") or 0), reverse=True)[:3]
    history = []
    for post in (state.get("publishedPosts") or [])[-5:]:
        history.append(post.get("visualFormat") or "kpi_card")

    source_parts: List[str] = []
    enrichment: Dict[str, Any] = {"series": [], "facts": {}, "errors": []}
    if online:
        cluster_ids = [c.get("cluster_id") for c in ranked if c.get("cluster_id")][:2]
        if cluster_ids:
            try:
                extracted = extractor.extract_clusters(candidates_payload, cluster_ids, max_urls=2)
                for cluster in extracted.get("clusters") or []:
                    if cluster.get("combined_text"):
                        source_parts.append(str(cluster["combined_text"]))
                        candidates_payload.setdefault("_sources_meta", {})[cluster.get("cluster_id")] = cluster.get("urls") or []
            except Exception as exc:  # noqa: BLE001
                log.warning("Full-text extraction failed: %s", type(exc).__name__)
    if not source_parts:
        for cluster in ranked[:3]:
            text = str(cluster.get("combined_text") or cluster.get("summary") or "")
            if text:
                source_parts.append(text)
    combined_text = "\n\n".join(source_parts)
    if online and combined_text:
        try:
            enrichment = enricher.enrich(combined_text, config, fetch=True)
            # source_text for verification includes facts pulled from APIs
            combined_text += "\n" + json.dumps(enrichment, ensure_ascii=False)
        except Exception as exc:  # noqa: BLE001
            log.warning("Market enrichment failed: %s", type(exc).__name__)

    extra = {
        "source_fulltext": combined_text[:9000],
        "enrichment": enrichment,
        "recent_visual_formats": history,
    }
    return extra, combined_text, enrichment


def generate_with_backend(
    backend: str,
    prompt: str,
    args: argparse.Namespace,
    config: Dict[str, Any],
    redact,
    output_path: Path,
) -> Tuple[Optional[Dict[str, Any]], Optional[str], str]:
    if backend == "openai_compat":
        data, model_used, reason = try_openai_compat(prompt, config, redact)
        if data is None:
            return None, None, reason
        data["modelUsed"] = model_used
        return data, model_used, ""
    primary = args.model
    if not primary or primary.strip().lower() == "auto":
        primary = config.get("defaultModel")
    models: List[str] = []
    for model in [primary] + list(config.get("fallbackModels") or []):
        if model and model not in models:
            models.append(model)
    last_reason = "no_models"
    for model in models:
        log.info("Trying OpenCode model %s", model)
        data, reason = run_opencode_model(model, prompt, output_path, args.standalone, redact)
        if data is not None:
            data["modelUsed"] = model
            return data, model, ""
        last_reason = reason
        log.warning("Model %s failed: %s", model, reason)
    return None, None, last_reason


def legacy_schedule_blocked() -> bool:
    """Return True for legacy cron runs; final-planner/final-control set the control flag."""
    return (
        os.environ.get("GITHUB_EVENT_NAME", "") == "schedule"
        and os.environ.get("FINAL_SCHEDULE_CONTROL", "") != "true"
    )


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
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--model", default=None)
    parser.add_argument("--rubric-hint", default="auto")
    parser.add_argument(
        "--provider", default="auto", choices=("auto", "opencode", "openai_compat")
    )
    parser.add_argument("--standalone", action="store_true")
    parser.add_argument("--offline-context", action="store_true", help="Skip network extraction/enrichment")
    args = parser.parse_args()

    output_path = Path(args.output)
    candidates_path = Path(args.candidates)
    config_path = Path(args.config)
    state_path = Path(args.state)
    redact = build_redactor()

    with config_path.open("r", encoding="utf-8") as fh:
        config = json.load(fh)
    if legacy_schedule_blocked():
        skip = {
            "should_post": False,
            "skip_reason": "legacy_schedule_disabled",
            "modelUsed": None,
        }
        write_output(output_path, skip)
        log.info("Legacy scheduled workflow detected; skip without LLM (final-planner.yml owns schedule)")
        return 0

    state: Dict[str, Any] = {}
    if state_path.exists():
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            state = {}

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

    # SignalScore gate: weak news day -> skip without spending an LLM call.
    # Scheduled polls and the weekly digest still run on quiet days.
    slot_kind = os.environ.get("FINAL_SLOT_KIND", "").strip().lower()
    bypass_gate = os.environ.get("FINAL_SIGNAL_GATE_BYPASS", "").strip() == "1"
    if (
        candidates_payload.get("signalGatePassed") is False
        and slot_kind not in ("poll", "digest")
        and not bypass_gate
    ):
        max_score = candidates_payload.get("maxSignalScore", 0)
        threshold = int((config.get("signals") or {}).get("minSignalScore", 50))
        skip = {
            "should_post": False,
            "skip_reason": f"signal_gate_below_threshold: max SignalScore {max_score} < {threshold}",
            "maxSignalScore": max_score,
            "modelUsed": None,
        }
        write_output(output_path, skip)
        log.info("SignalScore gate blocked publication (max=%s < %s)", max_score, threshold)
        return 0

    extra_context, source_text, enrichment = build_live_context(
        candidates_payload, config, state, online=not args.offline_context
    )
    grounding_source = build_grounding_source(candidates_payload, source_text)
    prompt = build_prompt(
        load_editorial_prompt(),
        candidates_payload,
        args.rubric_hint,
        output_path,
        extra_context,
    )

    provider = args.provider
    backends: List[str] = []
    if provider in ("auto", "opencode"):
        # OpenCode CLI is the primary engine.
        backends.append("opencode")
    if provider in ("auto", "openai_compat") and _openai_compat_providers(config):
        backends.append("openai_compat")
    if provider == "openai_compat" and "openai_compat" not in backends:
        backends = ["openai_compat"]
    if not backends:
        log.error("No generation backend configured")
        return EXIT_RETRY

    data: Optional[Dict[str, Any]] = None
    model_used: Optional[str] = None
    last_reason = "not_started"
    for backend in backends:
        data, model_used, last_reason = generate_with_backend(
            backend, prompt, args, config, redact, output_path
        )
        if data is not None:
            break
        log.warning("Backend %s failed (%s)", backend, redact(last_reason)[:200])
    if data is None:
        log.error("All generation models/backends failed")
        return EXIT_RETRY

    data["modelUsed"] = model_used
    data = normalize_special_rubrics(data, candidates_payload)
    verifier_cfg = config.get("verifier") or {}
    max_attempts = int(verifier_cfg.get("maxCorrections", 2))
    nli_cfg = config.get("nli") if isinstance(config.get("nli"), dict) else {}
    nli_model = str(
        nli_cfg.get("model")
        or next(iter(config.get("fallbackModels") or []), "")
        or "opencode/mimo-v2.6-flash-free"
    )
    verification: Dict[str, Any] = {"passed": True, "errors": [], "warnings": [], "nli": None}
    accepted_backend = "openai_compat" if "(openai_compat" in str(model_used or "") else "opencode"

    for attempt in range(max_attempts + 1):
        verification = verifier.verify_post(data, grounding_source, enrichment, config)
        nli_result: Optional[Dict[str, Any]] = None
        if verification.get("passed") or True:
            nli_result = verifier.nli_check(
                data,
                grounding_source,
                config,
                model=nli_model,
            )
            if nli_result.get("verdict") == "REFUTED":
                message = str(nli_result.get("reason") or "NLI: утверждение опровергнуто первоисточником")
                verification["errors"].append({"code": "NLI_REFUTED", "message": message})
                verification["passed"] = False
            elif nli_result.get("verdict") == "INSUFFICIENT_INFO":
                verification.setdefault("warnings", []).append(
                    {
                        "code": "NLI_INSUFFICIENT_INFO",
                        "message": str(nli_result.get("reason") or "NLI: недостаточно данных для подтверждения"),
                    }
                )
        verification["nli"] = nli_result
        data["nli"] = nli_result
        if verification.get("passed"):
            break
        log.warning(
            "Verifier attempt %d failed: %s",
            attempt + 1,
            "; ".join(e.get("code", "") for e in verification.get("errors", [])),
        )
        if attempt >= max_attempts:
            break
        feedback = verifier.format_feedback(verification)
        correction_prompt = (
            prompt
            + "\n\n## Итерация самокоррекции "
            + str(attempt + 1)
            + "\nПредыдущий отклонённый черновик (JSON):\n"
            + json.dumps({k: data.get(k) for k in ("rubric", "post_html", "cover", "source_urls")}, ensure_ascii=False)
            + "\n\n"
            + feedback
        )
        corrected, corrected_model, reason = generate_with_backend(
            accepted_backend, correction_prompt, args, config, redact, output_path
        )
        if corrected is None:
            log.warning("Correction attempt failed: %s", redact(reason)[:200])
            break
        corrected["modelUsed"] = corrected_model or model_used
        data = normalize_special_rubrics(corrected, candidates_payload)
        model_used = corrected.get("modelUsed")

    data["verifier_passed"] = bool(verification.get("passed"))
    data["verifier_errors"] = [
        f"{e.get('code')}: {e.get('message')}" for e in verification.get("errors", [])
    ][:12]
    data["verifier_report"] = {
        "passed": bool(verification.get("passed")),
        "errors": verification.get("errors", []),
        "warnings": verification.get("warnings", []),
        "grounding": verification.get("grounding"),
        "style": verification.get("style"),
        "nli": verification.get("nli"),
    }
    if not verification.get("passed"):
        fail_open = bool(verifier_cfg.get("failOpen", False))
        if fail_open:
            log.warning("Verifier failed but failOpen enabled; publishing with warnings")
        else:
            data = {
                "should_post": False,
                "skip_reason": "verification_failed: " + "; ".join(e.get("code", "") for e in verification.get("errors", [])[:4]),
                "verifier_passed": False,
                "verifier_errors": data.get("verifier_errors"),
                "modelUsed": data.get("modelUsed"),
            }
            write_output(output_path, data)
            log.warning("Verification failed after corrections, skipping publication")
            return 0

    if data.get("should_post", False):
        data = visual_router.finalize_visual_format(data, config, state, enrichment)

    write_output(output_path, data)
    log.info("Generated post via %s (verifier_passed=%s)", data.get("modelUsed"), data.get("verifier_passed"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
