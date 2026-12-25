#!/usr/bin/env python3
"""Pre-publish quality gate shared by control actions and the publisher.

The generator already blocks failed verification unless `verifier.failOpen` is
enabled.  This gate is the last line of defence: it also catches stale or
manually revived posts whose persisted verifier/NLI verdict says the content
must not be published.  It intentionally uses only the standard library so it
can be imported by the lightweight preflight job without installing deps.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional


def _dict(value: Any) -> Dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _collect_nli(post: Dict[str, Any], report: Dict[str, Any]) -> Dict[str, Any]:
    for candidate in (post.get("nli"), report.get("nli")):
        if isinstance(candidate, dict) and candidate:
            return candidate
    return {}


def _error_codes(post: Dict[str, Any], report: Dict[str, Any]) -> List[str]:
    codes: List[str] = []
    for source in (report.get("errors"), post.get("verifier_errors")):
        if not isinstance(source, list):
            continue
        for item in source:
            if isinstance(item, dict):
                code = str(item.get("code") or "").strip()
            else:
                code = str(item or "").split(":", 1)[0].strip()
            if code and code not in codes:
                codes.append(code)
    return codes


def evaluate(post: Optional[Dict[str, Any]], config: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Return a publish decision for a post dictionary.

    Verdict format:
      {"ok": bool, "blocked": bool, "failOpen": bool,
       "errors": [{"code", "message"}], "warnings": [...], "reason": str}
    """
    post_data = _dict(post)
    cfg = _dict(config)
    verifier_cfg = _dict(cfg.get("verifier"))
    fail_open = bool(verifier_cfg.get("failOpen", False))
    report = _dict(post_data.get("verifier_report"))
    nli = _collect_nli(post_data, report)
    nli_verdict = str(nli.get("verdict") or "").strip().upper()
    codes = set(_error_codes(post_data, report))

    errors: List[Dict[str, str]] = []
    if post_data.get("verifier_passed") is False or report.get("passed") is False:
        if "NLI_REFUTED" in codes:
            message = str(nli.get("reason") or "NLI: утверждение опровергнуто первоисточником")
            errors.append({"code": "NLI_REFUTED", "message": message})
        else:
            detail = ", ".join(_error_codes(post_data, report)[:4]) or "verifier_passed=false"
            errors.append(
                {
                    "code": "VERIFIER_FAILED",
                    "message": f"Верификатор не подтвердил публикацию: {detail}",
                }
            )
    if nli_verdict == "REFUTED" and not any(e["code"] == "NLI_REFUTED" for e in errors):
        errors.append(
            {
                "code": "NLI_REFUTED",
                "message": str(nli.get("reason") or "NLI: утверждение опровергнуто первоисточником"),
            }
        )
    if "NLI_REFUTED" in codes and not any(e["code"] == "NLI_REFUTED" for e in errors):
        errors.append(
            {
                "code": "NLI_REFUTED",
                "message": "Верификатор зафиксировал вердикт NLI_REFUTED",
            }
        )

    if not errors:
        return {
            "ok": True,
            "blocked": False,
            "failOpen": fail_open,
            "errors": [],
            "warnings": [],
            "reason": "",
        }

    if fail_open:
        return {
            "ok": True,
            "blocked": False,
            "failOpen": True,
            "errors": errors,
            "warnings": [
                {
                    "code": "VERIFIER_FAIL_OPEN",
                    "message": "Проверка не пройдена, но verifier.failOpen=true — публикация разрешена с предупреждением",
                }
            ],
            "reason": "",
        }

    unique_codes: List[str] = []
    for error in errors:
        if error["code"] not in unique_codes:
            unique_codes.append(error["code"])
    return {
        "ok": False,
        "blocked": True,
        "failOpen": False,
        "errors": errors,
        "warnings": [],
        "reason": "quality_gate: " + ", ".join(unique_codes),
    }
