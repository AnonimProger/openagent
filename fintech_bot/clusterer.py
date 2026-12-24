#!/usr/bin/env python3
"""Cross-source event clustering and SignalScore ranking for FinAl.

Stage 1 of fintech_bot v2:
- groups candidates that describe the same event using entity aliases and
  TF-IDF cosine similarity of titles/summaries;
- computes an interpretable SignalScore (0-100) per cluster;
- lets the pipeline skip weak days without calling the LLM (gate >= 50).

The module is pure Python (no heavy ML dependencies) and is both importable
and usable as a CLI.
"""

from __future__ import annotations

import argparse
import json
import logging
import math
import re
import sys
import tempfile
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

log = logging.getLogger("fintech.clusterer")

DEFAULT_MIN_SIGNAL_SCORE = 50
DEFAULT_FLAGSHIP_SCORE = 70

# canonical entity -> aliases / regex fragments (matched case-insensitively)
ENTITY_ALIASES: Dict[str, List[str]] = {
    "sber": ["sber", "сбер", "сбербанк", "sberbank"],
    "vtb": ["vtb", "втб"],
    "tbank": ["tbank", "т-банк", "тинькофф", "tinkoff"],
    "cbr": ["cbr", "цб рф", "банк россии", "central bank of russia", "цб"],
    "fed": ["fed", "фрс", "federal reserve", "powell", "пауэлл"],
    "moex": ["moex", "мосбиржа", "московская биржа"],
    "sec": ["sec", "edgar", "комиссия по ценным бумагам"],
    "openai": ["openai", "chatgpt", "gpt-5", "gpt-4", "сэм альтман", "sam altman"],
    "anthropic": ["anthropic", "claude"],
    "google": ["google", "deepmind", "gemini", "гугл"],
    "nvidia": ["nvidia", "нвидиа", "nvda", "cuda"],
    "microsoft": ["microsoft", "msft", "azure", "майкрософт"],
    "meta": ["meta", "llama", "zuckerberg", "цукерберг"],
    "apple": ["apple", "aapl", "iphone"],
    "bitcoin": ["bitcoin", "btc", "биткоин", "биткойн"],
    "ethereum": ["ethereum", "eth", "эфириум", "эфир"],
    "stablecoin": ["stablecoin", "стейблкоин", "usdt", "usdc", "tether"],
    "cbdc": ["cbdc", "цифровой рубль", "digital ruble"],
    "sbp": ["sbp", "сбп", "быстрые платежи"],
    "ipo": ["ipo", "spac", "размещение акций"],
    "inflation": ["inflation", "инфляция", "cpi"],
    "key_rate": ["ключевая ставка", "key rate", "ставка цб"],
    "datacenter": ["datacenter", "data center", "дата-центр", "датацентр", "цод"],
    "gpu": ["gpu", "h100", "h200", "b200", "gb200", "видеокарт"],
    "llm": ["llm", "инференс", "inference", "токен", "tokens"],
    "kubernetes": ["kubernetes", "k8s"],
    "postgres": ["postgres", "postgresql"],
    "vllm": ["vllm"],
    "ollama": ["ollama"],
}

FINANCE_TERMS = {
    "банк", "банки", "ставка", "ставки", "инфляция", "рубль", "рубля", "доллар",
    "акции", "облигации", "офз", "дивиденды", "отчётность", "выручка", "прибыль",
    "капитал", "кредит", "ипотека", "платежи", "платёж", "платеж", "финтех",
    "биржа", "инвестор", "инвесторы", "рынок", "фондирование", "маржа",
    "маржинальность", "котировки", "эмитент", "цб", "фрс", "sec", "ipo",
    "bank", "banks", "rate", "inflation", "revenue", "profit", "earnings",
    "payments", "fintech", "market", "stocks", "bonds", "credit", "treasury",
    "capex", "fees", "margin", "valuation", "ipo", "dividend",
}
TECH_TERMS = {
    "ии", "нейросеть", "нейросети", "модель", "модели", "llm", "gpu", "чип",
    "чипы", "облако", "облака", "инфраструктура", "дата-центр", "датацентр",
    "инференс", "токены", "токен", "open-source", "opensource", "релиз",
    "разработка", "разработчики", "api", "sdk", "платформа", "софт",
    "ai", "model", "models", "inference", "chip", "chips", "cloud",
    "infrastructure", "datacenter", "open source", "release", "developer",
    "developers", "kubernetes", "database", "software", "agent", "agents",
}

OFFICIAL_SOURCE_HINTS = (
    "cbr.ru", "moex.com", "sec.gov", "fred.stlouisfed.org", "openai.com",
    "deepmind.google", "blog.google", "mistral.ai", "nvidia.com",
    "aws.amazon.com", "huggingface.co", "github.com", "e-disclosure.ru",
)

WORD_RE = re.compile(r"[a-zа-яё0-9]+", re.IGNORECASE)
NUMBER_RE = re.compile(r"(?<![A-Za-zА-Яа-яЁё])\d[\d\s\u00a0.,]*\d|\d", re.UNICODE)


def _alias_pattern(alias: str) -> re.Pattern:
    escaped = re.escape(alias.lower())
    return re.compile(rf"(?<![\w]){escaped}(?![\w])", re.IGNORECASE)


_ENTITY_PATTERNS: Dict[str, List[re.Pattern]] = {
    canonical: [_alias_pattern(alias) for alias in aliases]
    for canonical, aliases in ENTITY_ALIASES.items()
}


def extract_entities(text: str) -> Set[str]:
    lowered = (text or "").lower()
    found: Set[str] = set()
    for canonical, patterns in _ENTITY_PATTERNS.items():
        for pattern in patterns:
            if pattern.search(lowered):
                found.add(canonical)
                break
    return found


def tokenize(text: str) -> List[str]:
    words = [w.lower() for w in WORD_RE.findall(text or "")]
    # light Russian stemming: drop common endings without external deps
    result = []
    for word in words:
        if len(word) > 5 and word.endswith(("ами", "ями", "ого", "его", "ыми", "ими")):
            word = word[:-3]
        elif len(word) > 4 and word.endswith(("а", "я", "ы", "и", "у", "ю", "е", "о")):
            word = word[:-1]
        if len(word) >= 2:
            result.append(word)
    return result


def cosine(a: Dict[str, float], b: Dict[str, float]) -> float:
    if not a or not b:
        return 0.0
    if len(a) > len(b):
        a, b = b, a
    dot = sum(value * b.get(term, 0.0) for term, value in a.items())
    if dot <= 0:
        return 0.0
    norm_a = math.sqrt(sum(v * v for v in a.values()))
    norm_b = math.sqrt(sum(v * v for v in b.values()))
    if norm_a <= 0 or norm_b <= 0:
        return 0.0
    return dot / (norm_a * norm_b)


def tfidf_vectors(documents: Sequence[str]) -> List[Dict[str, float]]:
    tokenized = [tokenize(doc) for doc in documents]
    df: Counter = Counter()
    for tokens in tokenized:
        for term in set(tokens):
            df[term] += 1
    total = max(len(documents), 1)
    vectors: List[Dict[str, float]] = []
    for tokens in tokenized:
        tf = Counter(tokens)
        length = max(len(tokens), 1)
        vec: Dict[str, float] = {}
        for term, count in tf.items():
            idf = math.log((total + 1) / (df[term] + 1)) + 1.0
            vec[term] = (count / length) * idf
        vectors.append(vec)
    return vectors


def _candidate_text(item: Dict[str, Any]) -> str:
    return f"{item.get('title', '')} {item.get('summary', '')}"


def _published_ts(item: Dict[str, Any]) -> float:
    raw = item.get("published_at")
    if not raw:
        return 0.0
    try:
        dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return 0.0


def cluster_candidates(
    candidates: Sequence[Dict[str, Any]],
    title_threshold: float = 0.30,
    summary_threshold: float = 0.42,
    shared_entity_threshold: float = 0.08,
) -> List[Dict[str, Any]]:
    """Group candidates describing the same event.

    Rules for joining a cluster:
    - TF-IDF cosine of titles >= title_threshold (strong lexical match), OR
    - shared entity AND combined-text cosine >= shared_entity_threshold, OR
    - combined-text cosine >= summary_threshold.
    """
    items = [dict(c) for c in candidates if isinstance(c, dict) and c.get("title")]
    if not items:
        return []
    titles = [str(item.get("title", "")) for item in items]
    texts = [_candidate_text(item) for item in items]
    title_vecs = tfidf_vectors(titles)
    text_vecs = tfidf_vectors(texts)
    entities = [extract_entities(text + " " + str(item.get("source", ""))) for text, item in zip(texts, items)]

    clusters: List[Dict[str, Any]] = []
    for idx, item in enumerate(items):
        best_cluster: Optional[Dict[str, Any]] = None
        best_score = 0.0
        for cluster in clusters:
            lex_title = max(cosine(title_vecs[idx], title_vecs[j]) for j in cluster["_indices"])
            lex_text = max(cosine(text_vecs[idx], text_vecs[j]) for j in cluster["_indices"])
            shared = entities[idx] & cluster["entities"]
            joined = False
            score = lex_title
            if lex_title >= title_threshold:
                joined = True
            elif shared and (len(shared) >= 2 or lex_text >= shared_entity_threshold):
                joined = True
                score = lex_text + 0.01 * len(shared)
            elif lex_text >= summary_threshold:
                joined = True
                score = lex_text
            if joined and score > best_score:
                best_score = score
                best_cluster = cluster
        if best_cluster is None:
            clusters.append(
                {
                    "_indices": [idx],
                    "entities": set(entities[idx]),
                    "items": [item],
                }
            )
        else:
            best_cluster["_indices"].append(idx)
            best_cluster["entities"] |= entities[idx]
            best_cluster["items"].append(item)

    serialized: List[Dict[str, Any]] = []
    for number, cluster in enumerate(clusters):
        cluster_items = cluster["items"]
        # order items: dated first, newer first
        cluster_items.sort(key=lambda it: (1 if it.get("published_at") else 0, _published_ts(it)), reverse=True)
        lead = max(
            cluster_items,
            key=lambda it: (
                _source_priority(it),
                _published_ts(it),
                len(str(it.get("summary", ""))),
            ),
        )
        urls: List[str] = []
        for it in cluster_items:
            url = str(it.get("url") or "").strip()
            if url and url not in urls:
                urls.append(url)
        sources = {str(it.get("source") or it.get("source_id") or "unknown") for it in cluster_items}
        topics = {str(it.get("topic") or "market") for it in cluster_items}
        serialized.append(
            {
                "cluster_id": f"c{number + 1}",
                "title": str(lead.get("title") or ""),
                "summary": str(lead.get("summary") or ""),
                "topic": _dominant_topic(topics),
                "topics": sorted(topics),
                "entities": sorted(cluster["entities"]),
                "sources": sorted(sources),
                "source_count": len(sources),
                "urls": urls,
                "items": cluster_items,
                "published_at": max((it.get("published_at") or "" for it in cluster_items), default=""),
                "combined_text": " ".join(_candidate_text(it) for it in cluster_items),
            }
        )
    return serialized


def _dominant_topic(topics: Set[str]) -> str:
    if not topics:
        return "market"
    for preferred in ("fintech", "market", "it"):
        if preferred in topics:
            return preferred
    return sorted(topics)[0]


def _source_priority(item: Dict[str, Any]) -> int:
    source_type = str(item.get("source_type") or "").lower()
    url = str(item.get("url") or "").lower()
    if source_type == "official" or any(hint in url for hint in OFFICIAL_SOURCE_HINTS):
        return 3
    if source_type == "telegram":
        return 0
    return 2


def _is_official(item: Dict[str, Any]) -> bool:
    source_type = str(item.get("source_type") or "").lower()
    if source_type in ("official", "github_release", "sec", "cbr", "moex"):
        return True
    haystack = (
        str(item.get("url") or "") + " " + str(item.get("source") or "")
    ).lower()
    return any(hint in haystack for hint in OFFICIAL_SOURCE_HINTS)


def _count_quant_numbers(text: str) -> int:
    count = 0
    for match in NUMBER_RE.finditer(text or ""):
        raw = match.group(0)
        digits = re.sub(r"\D", "", raw)
        if len(digits) >= 2:
            count += 1
        elif len(digits) == 1 and raw.strip().endswith("%"):
            count += 1
    return count


def _tokens_set(text: str) -> Set[str]:
    return set(tokenize(text))


def _jaccard(a: Set[str], b: Set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


def compute_signal_score(
    cluster: Dict[str, Any],
    recent_topics: Optional[Sequence[Dict[str, Any]]] = None,
    has_market_series: bool = False,
) -> Dict[str, Any]:
    items = cluster.get("items") or []
    text = cluster.get("combined_text") or ""
    lowered = text.lower()

    # S_cluster: 0-30
    source_count = int(cluster.get("source_count") or len(cluster.get("sources") or []))
    hn_score = 0
    hf_upvotes = 0
    for item in items:
        for field in ("score", "points"):
            try:
                hn_score = max(hn_score, int(item.get(field) or 0))
            except (TypeError, ValueError):
                pass
        for field in ("upvotes", "votes"):
            try:
                hf_upvotes = max(hf_upvotes, int(item.get(field) or 0))
            except (TypeError, ValueError):
                pass
    if source_count >= 3 or hn_score >= 200 or hf_upvotes >= 40:
        s_cluster = 30
    elif source_count == 2:
        s_cluster = 15
    elif source_count == 1:
        s_cluster = 5
    else:
        s_cluster = 0

    # S_source: 0-25
    if any(_is_official(item) and _source_priority(item) == 3 for item in items):
        s_source = 25
    elif any(str(it.get("source_type") or "").lower() != "telegram" for it in items):
        s_source = 15
    else:
        s_source = 5
    # A bare Telegram repost without any external link is weak.
    urls = cluster.get("urls") or []
    if all("t.me/" in str(u) for u in urls) and urls:
        s_source = min(s_source, 5)

    # S_quant: 0-20
    quant_count = _count_quant_numbers(text)
    if quant_count >= 3 or has_market_series:
        s_quant = 20
    elif quant_count >= 1:
        s_quant = 10
    else:
        s_quant = 0

    # S_fit: 0-15
    finance_hits = sum(1 for term in FINANCE_TERMS if term in lowered)
    tech_hits = sum(1 for term in TECH_TERMS if term in lowered)
    entity_finance = bool({"cbr", "fed", "moex", "sec", "sber", "vtb", "tbank", "bitcoin", "stablecoin", "ipo"} & set(cluster.get("entities") or []))
    entity_tech = bool({"openai", "anthropic", "google", "nvidia", "microsoft", "meta", "apple", "llm", "gpu", "datacenter", "vllm", "ollama", "kubernetes", "postgres"} & set(cluster.get("entities") or []))
    if (finance_hits >= 1 and tech_hits >= 1) or (entity_finance and entity_tech):
        s_fit = 15
    elif finance_hits >= 1 or tech_hits >= 1 or entity_finance or entity_tech:
        s_fit = 8
    else:
        s_fit = 0

    # S_novelty: -30 .. +10
    title_tokens = _tokens_set(str(cluster.get("title") or ""))
    s_novelty = 10
    if recent_topics:
        for recent in recent_topics:
            recent_text = f"{recent.get('headline', '')} {recent.get('topic_fingerprint', '')}"
            similarity = _jaccard(title_tokens, _tokens_set(str(recent_text)))
            if similarity >= 0.72:
                s_novelty = -30
                break
        else:
            current_numbers = {m.group(0) for m in NUMBER_RE.finditer(text)}
            for recent in recent_topics:
                recent_text = f"{recent.get('headline', '')} {recent.get('topic_fingerprint', '')}"
                if _jaccard(title_tokens, _tokens_set(str(recent_text))) >= 0.45:
                    if current_numbers - {m.group(0) for m in NUMBER_RE.finditer(recent_text)}:
                        s_novelty = 5
                    break

    total = max(0, min(100, s_cluster + s_source + s_quant + s_fit + s_novelty))
    return {
        "total": total,
        "S_cluster": s_cluster,
        "S_source": s_source,
        "S_quant": s_quant,
        "S_fit": s_fit,
        "S_novelty": s_novelty,
    }


def rank_clusters(
    candidates: Sequence[Dict[str, Any]],
    recent_topics: Optional[Sequence[Dict[str, Any]]] = None,
    config: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    cfg = (config or {}).get("signals") or {}
    clusters = cluster_candidates(
        candidates,
        title_threshold=float(cfg.get("titleSimilarityThreshold", 0.30)),
        summary_threshold=float(cfg.get("summarySimilarityThreshold", 0.42)),
        shared_entity_threshold=float(cfg.get("sharedEntityThreshold", 0.08)),
    )
    for cluster in clusters:
        cluster["signal"] = compute_signal_score(cluster, recent_topics)
        cluster["signal_score"] = cluster["signal"]["total"]
    clusters.sort(key=lambda c: (c["signal_score"], c["source_count"], c.get("published_at") or ""), reverse=True)
    return clusters


def enrich_candidates(
    candidates: Sequence[Dict[str, Any]],
    recent_topics: Optional[Sequence[Dict[str, Any]]] = None,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], bool]:
    """Attach signal metadata to candidates and return (candidates, clusters, gate_passed)."""
    clusters = rank_clusters(candidates, recent_topics, config)
    by_url: Dict[str, Dict[str, Any]] = {}
    for cluster in clusters:
        for item in cluster["items"]:
            key = str(item.get("url") or item.get("canonical_url") or "")
            if key:
                by_url[key] = cluster
    annotated: List[Dict[str, Any]] = []
    for item in candidates:
        copy_item = dict(item)
        key = str(copy_item.get("url") or copy_item.get("canonical_url") or "")
        cluster = by_url.get(key)
        if cluster is None:
            # find by canonical url fallback
            for candidate_cluster in clusters:
                if any(
                    (str(it.get("canonical_url") or "") == str(copy_item.get("canonical_url") or ""))
                    and copy_item.get("canonical_url")
                    for it in candidate_cluster["items"]
                ):
                    cluster = candidate_cluster
                    break
        if cluster is not None:
            copy_item["cluster_id"] = cluster["cluster_id"]
            copy_item["cluster_size"] = cluster["source_count"]
            copy_item["signal_score"] = cluster["signal_score"]
            copy_item["signal_breakdown"] = cluster["signal"]
            copy_item["entities"] = cluster["entities"]
        else:
            copy_item["signal_score"] = 0
        annotated.append(copy_item)
    annotated.sort(
        key=lambda it: (int(it.get("signal_score") or 0), 1 if it.get("has_date") else 0, it.get("published_at") or ""),
        reverse=True,
    )
    threshold = int(((config or {}).get("signals") or {}).get("minSignalScore", DEFAULT_MIN_SIGNAL_SCORE))
    max_score = clusters[0]["signal_score"] if clusters else 0
    return annotated, clusters, max_score >= threshold


def _compact_cluster(cluster: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "cluster_id": cluster["cluster_id"],
        "title": cluster["title"],
        "summary": cluster["summary"],
        "topic": cluster["topic"],
        "entities": cluster["entities"],
        "sources": cluster["sources"],
        "source_count": cluster["source_count"],
        "urls": cluster["urls"],
        "published_at": cluster["published_at"],
        "signal_score": cluster.get("signal_score", 0),
        "signal": cluster.get("signal", {}),
        "items": cluster["items"],
    }


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    script_dir = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser(description="Cluster FinAl candidates and score signal")
    parser.add_argument("--candidates", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json"))
    parser.add_argument("--state", default=str(script_dir / "state.json"))
    parser.add_argument("--config", default=str(script_dir / "config.json"))
    parser.add_argument("--output", default=str(Path(tempfile.gettempdir()) / "fintech_clusters.json"))
    args = parser.parse_args()

    with Path(args.candidates).open("r", encoding="utf-8") as fh:
        payload = json.load(fh)
    if isinstance(payload, dict):
        candidates = payload.get("candidates") or []
        recent = payload.get("recentlyPublishedTopics") or []
    else:
        candidates = payload
        recent = []
    if not recent and Path(args.state).exists():
        try:
            state = json.loads(Path(args.state).read_text(encoding="utf-8"))
            recent = [
                {
                    "topic_fingerprint": p.get("topic_fingerprint"),
                    "headline": p.get("headline"),
                    "rubric": p.get("rubric"),
                }
                for p in (state.get("publishedPosts") or [])[-15:]
            ]
        except (OSError, json.JSONDecodeError):
            pass
    config: Dict[str, Any] = {}
    if Path(args.config).exists():
        try:
            config = json.loads(Path(args.config).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            config = {}

    clusters = rank_clusters(candidates, recent, config)
    threshold = int((config.get("signals") or {}).get("minSignalScore", DEFAULT_MIN_SIGNAL_SCORE))
    max_score = clusters[0]["signal_score"] if clusters else 0
    output = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "maxSignalScore": max_score,
        "signalGatePassed": max_score >= threshold,
        "clusters": [_compact_cluster(c) for c in clusters],
    }
    Path(args.output).write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info("Clustered %d candidates into %d clusters, max SignalScore=%d", len(candidates), len(clusters), max_score)
    return 0


if __name__ == "__main__":
    sys.exit(main())
