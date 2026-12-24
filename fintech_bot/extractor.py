#!/usr/bin/env python3
"""Full-text source extraction for the FinAl pipeline (stage 2).

Uses trafilatura when installed and falls back to a conservative
BeautifulSoup paragraph extractor. Extracted text is the ground truth for
verifier.py, so navigation, scripts and boilerplate are stripped.
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests
from bs4 import BeautifulSoup

try:  # optional dependency; requirements.txt installs it in CI
    import trafilatura  # type: ignore
except Exception:  # noqa: BLE001
    trafilatura = None

log = logging.getLogger("fintech.extractor")

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 FinAlBot/2.0"
)
MIN_USEFUL_CHARS = 400
MAX_SOURCE_CHARS = 12000
HTTP_TIMEOUT = 20


def _clean_text(text: str) -> str:
    text = (text or "").replace("\xa0", " ")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def extract_with_trafilatura(html: str, url: str = "") -> str:
    if trafilatura is None:
        return ""
    try:
        extracted = trafilatura.extract(
            html,
            url=url or None,
            include_comments=False,
            include_tables=True,
            include_links=True,
            favor_precision=True,
            deduplicate=True,
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("trafilatura failed: %s", type(exc).__name__)
        return ""
    return _clean_text(extracted or "")


def extract_with_bs4(html: str) -> str:
    soup = BeautifulSoup(html or "", "html.parser")
    for tag in soup(["script", "style", "noscript", "svg", "form", "iframe", "nav", "footer", "header", "aside"]):
        tag.decompose()
    root = soup.find("article") or soup.find("main") or soup.body or soup
    paragraphs: List[str] = []
    seen = set()
    for element in root.find_all(["p", "h2", "h3", "li", "blockquote", "td"]):
        text = _clean_text(element.get_text(" ", strip=True))
        if len(text) < 40 and element.name not in ("h2", "h3"):
            continue
        if text in seen:
            continue
        seen.add(text)
        paragraphs.append(text)
    if len(" ".join(paragraphs)) < 150:
        fallback = _clean_text(root.get_text("\n", strip=True))
        if len(fallback) > len(" ".join(paragraphs)):
            return fallback
    return _clean_text("\n\n".join(paragraphs))


def extract_fulltext(html: str, url: str = "") -> Dict[str, Any]:
    text = extract_with_trafilatura(html, url)
    method = "trafilatura"
    if len(text) < MIN_USEFUL_CHARS:
        fallback = extract_with_bs4(html)
        if len(fallback) > len(text):
            text = fallback
            method = "bs4_fallback"
    text = text[:MAX_SOURCE_CHARS]
    return {"text": text, "method": method, "char_count": len(text)}


def fetch_and_extract(session: requests.Session, url: str) -> Dict[str, Any]:
    try:
        response = session.get(url, timeout=HTTP_TIMEOUT)
        response.raise_for_status()
    except requests.RequestException as exc:
        return {"url": url, "text": "", "method": "error", "char_count": 0, "error": type(exc).__name__}
    content_type = response.headers.get("Content-Type", "")
    if content_type and "html" not in content_type.lower() and "xml" not in content_type.lower():
        return {"url": url, "text": "", "method": "skipped_non_html", "char_count": 0, "error": content_type[:60]}
    html = response.content.decode(response.encoding or "utf-8", errors="replace")
    result = extract_fulltext(html, url)
    result["url"] = url
    result["title"] = _extract_title(html)
    return result


def _extract_title(html: str) -> str:
    soup = BeautifulSoup(html or "", "html.parser")
    if soup.title and soup.title.string:
        return _clean_text(soup.title.string)[:300]
    og = soup.find("meta", attrs={"property": "og:title"})
    if og and og.get("content"):
        return _clean_text(str(og["content"]))[:300]
    return ""


def build_session() -> requests.Session:
    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
        }
    )
    return session


def extract_urls(urls: List[str], max_urls: int = 3) -> List[Dict[str, Any]]:
    session = build_session()
    results: List[Dict[str, Any]] = []
    for index, url in enumerate(urls[:max_urls]):
        if not str(url).startswith(("http://", "https://")):
            continue
        if index > 0:
            time.sleep(0.8)
        result = fetch_and_extract(session, str(url))
        results.append(result)
        if result.get("text"):
            log.info("Extracted %d chars from %s (%s)", result["char_count"], url, result["method"])
        else:
            log.warning("Extraction failed for %s: %s", url, result.get("error") or result.get("method"))
    return results


def extract_clusters(payload: Dict[str, Any], clusters: List[str], max_urls: int = 3) -> Dict[str, Any]:
    cluster_map = {c.get("cluster_id"): c for c in payload.get("clusters") or [] if isinstance(c, dict)}
    selected = [cluster_map[cid] for cid in clusters if cid in cluster_map]
    documents: List[Dict[str, Any]] = []
    for cluster in selected:
        urls = list(cluster.get("urls") or [])
        for item in cluster.get("items") or []:
            url = item.get("url")
            if url and url not in urls:
                urls.append(url)
        extractions = extract_urls(urls, max_urls=max_urls)
        documents.append(
            {
                "cluster_id": cluster.get("cluster_id"),
                "title": cluster.get("title"),
                "urls": [e["url"] for e in extractions if e.get("text")],
                "documents": extractions,
                "combined_text": "\n\n".join(e["text"] for e in extractions if e.get("text")),
            }
        )
    return {"generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "clusters": documents}


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    parser = argparse.ArgumentParser(description="Extract full text for FinAl top clusters")
    parser.add_argument("--candidates", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json"))
    parser.add_argument("--clusters", nargs="*", default=None, help="Cluster IDs, default top 3 by SignalScore")
    parser.add_argument("--max-urls", type=int, default=3)
    parser.add_argument("--max-chars", type=int, default=MAX_SOURCE_CHARS)
    parser.add_argument("--output", default=str(Path(tempfile.gettempdir()) / "fintech_sources.json"))
    args = parser.parse_args()

    with Path(args.candidates).open("r", encoding="utf-8") as fh:
        payload = json.load(fh)
    if not isinstance(payload, dict):
        payload = {"clusters": []}
    clusters_payload = payload.get("clusters") or []
    if args.clusters:
        cluster_ids = args.clusters
    else:
        ranked = sorted(clusters_payload, key=lambda c: int(c.get("signal_score") or 0), reverse=True)
        cluster_ids = [c.get("cluster_id") for c in ranked[:3] if c.get("cluster_id")]
    result = extract_clusters(payload, cluster_ids, max_urls=max(1, args.max_urls))
    for cluster in result["clusters"]:
        for doc in cluster["documents"]:
            doc["text"] = doc.get("text", "")[: args.max_chars]
            doc["char_count"] = len(doc["text"])
        cluster["combined_text"] = cluster["combined_text"][: args.max_chars * max(1, args.max_urls)]
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info("Extracted %d clusters to %s", len(result["clusters"]), output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
