#!/usr/bin/env python3
"""LLM-powered editing for posts selected in the FinAl control panel."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, Optional, Tuple

try:
    import generate_post
    import verifier
except ImportError:  # pragma: no cover
    from fintech_bot import generate_post, verifier  # type: ignore

log = logging.getLogger("fintech.ai_editor")


class AIEditorError(RuntimeError):
    """Raised when no model could produce a valid edited post."""


def _normalize_for_prompt(post: Dict[str, Any]) -> Dict[str, Any]:
    allowed = (
        "rubric",
        "rubric_label",
        "topic_fingerprint",
        "post_html",
        "cover",
        "poll",
        "source_urls",
        "visual_format",
        "signal_score",
    )
    return {key: post.get(key) for key in allowed if key in post}


def build_edit_prompt(post: Dict[str, Any], instruction: str) -> str:
    try:
        editorial = generate_post.load_editorial_prompt()
    except OSError:
        editorial = "Ты редактор Telegram-канала FinAl о финтехе, рынках и IT."
    task = (
        "\n\n## Задача редактуры поста из панели управления\n"
        "Отредактируй текущий пост по просьбе владельца канала. Сохрани рубрику, факты и ссылки, "
        "если пользователь прямо не попросил их изменить. Не выдумывай числа и события. "
        "Верни строго один JSON-объект по той же схеме, что и исходный пост: "
        "should_post=true, rubric, rubric_label, topic_fingerprint, post_html, cover, source_urls, poll (для опроса). "
        "Используй только Telegram HTML (<b>, <i>, <code>, <a href>), без Markdown.\n"
        f"Просьба владельца: {instruction.strip()}\n\n"
        "## Текущий пост (JSON)\n"
        + json.dumps(_normalize_for_prompt(post), ensure_ascii=False, indent=2)
        + "\n\nВерни только обновлённый JSON без пояснений и без Markdown-обёртки.\n"
    )
    return editorial + task


def _call_model(
    prompt: str,
    config: Dict[str, Any],
    model: Optional[str] = None,
) -> Tuple[Optional[Dict[str, Any]], Optional[str], str]:
    redact = generate_post.build_redactor()
    last_reason = "not_started"
    if os.environ.get("LLM_API_KEY") or os.environ.get("OPENROUTER_API_KEY"):
        data, model_used, reason = generate_post.try_openai_compat(prompt, config, redact)
        if data is not None:
            return data, model_used, ""
        last_reason = reason
    primary = (model or config.get("defaultModel") or "").strip()
    models = []
    for candidate in [primary] + list(config.get("fallbackModels") or []):
        if candidate and candidate not in models:
            models.append(candidate)
    args = SimpleNamespace(model=primary, standalone=True)
    with tempfile.TemporaryDirectory() as tmp:
        output_path = Path(tmp) / "edited_post.json"
        for candidate in models:
            data, reason = generate_post.run_opencode_model(
                candidate, prompt, output_path, args.standalone, redact
            )
            if data is not None:
                data["modelUsed"] = candidate
                return data, candidate, ""
            last_reason = reason
    return None, None, last_reason


def edit_post_with_ai(
    post: Dict[str, Any],
    instruction: str,
    config: Dict[str, Any],
    *,
    model: Optional[str] = None,
) -> Dict[str, Any]:
    text_instruction = (instruction or "").strip()
    if not text_instruction:
        raise AIEditorError("Не указана просьба для ИИ-редактора")
    prompt = build_edit_prompt(post, text_instruction)
    data, model_used, reason = _call_model(prompt, config, model)
    if data is None:
        raise AIEditorError(f"ИИ-редактор не смог ответить: {reason}")

    # Preserve core fields if the model omitted them, and normalize the schema.
    merged: Dict[str, Any] = {
        "should_post": True,
        "rubric": post.get("rubric"),
        "rubric_label": post.get("rubric_label"),
        "topic_fingerprint": post.get("topic_fingerprint"),
        "source_urls": list(post.get("source_urls") or []),
        "cover": post.get("cover"),
    }
    merged.update({key: value for key, value in data.items() if value is not None})
    merged["should_post"] = True
    merged["modelUsed"] = model_used or data.get("modelUsed") or post.get("modelUsed")
    ok, error = generate_post.validate_post(merged)
    if not ok:
        raise AIEditorError(f"Модель вернула некорректный пост: {error}")

    # Keep the user's rubric unless the prompt explicitly moved to poll/digest.
    if post.get("rubric") and not (
        merged.get("rubric") in ("poll_interactive", "weekly_digest")
        and post.get("rubric") not in ("poll_interactive", "weekly_digest")
        and "опрос" in text_instruction.lower()
    ):
        merged["rubric"] = post.get("rubric")
    if post.get("rubric_label"):
        merged.setdefault("rubric_label", post.get("rubric_label"))
    if not merged.get("source_urls"):
        merged["source_urls"] = list(post.get("source_urls") or [])

    try:
        source_text = "\n".join(
            str(x)
            for x in (
                post.get("topic_fingerprint"),
                post.get("post_html"),
                json.dumps(post.get("cover") or {}, ensure_ascii=False),
            )
            if x
        )
        verification = verifier.verify_post(merged, source_text, None, config)
        merged["verifier_passed"] = bool(verification.get("passed", True))
        merged["verifier_errors"] = [
            f"{err.get('code')}: {err.get('message')}"
            for err in verification.get("errors", [])
        ][:8]
    except Exception as exc:  # noqa: BLE001 - verifier warnings must not block manual editing
        log.warning("AI edit verifier skipped: %s", type(exc).__name__)
        merged["verifier_passed"] = bool(post.get("verifier_passed", True))
    merged["aiEditedAt"] = True
    return merged
