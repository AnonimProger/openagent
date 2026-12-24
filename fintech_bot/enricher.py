#!/usr/bin/env python3
"""Live market-data enrichment for FinAl (stage 3).

Pulls real time series and facts from free primary APIs ($0):
MOEX ISS, Bank of Russia (CBR), FRED CSV, SEC EDGAR XBRL, CoinGecko Demo,
and optionally Finnhub Free.

Important: yfinance/Yahoo Finance is intentionally NOT used: Yahoo blocks
cloud runner IPs (HTTP 429 on the first TLS-fingerprinted request), so the
pipeline relies only on endpoints that work from GitHub Actions.

The module exposes pure parsers (unit-testable offline) and a small network
enrichment entry point.
"""

from __future__ import annotations

import argparse
import csv
import io
import json
import logging
import os
import re
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import requests

log = logging.getLogger("fintech.enricher")

USER_AGENT = "FinAlBot/2.0 (analytics; contact: fintech-bot@example.com)"
HTTP_TIMEOUT = 15
MAX_SERIES_POINTS = 12

SEC_UA = "FinAl Research Bot fintech-bot@example.com"

TICKER_TO_CIK: Dict[str, str] = {
    "NVDA": "0001045810",
    "AAPL": "0000320193",
    "MSFT": "0000789019",
    "GOOGL": "0001652044",
    "META": "0001326801",
    "COIN": "0001679788",
    "JPM": "0000019617",
    "V": "0001403161",
    "MA": "0001141391",
}

MOEX_SECIDS = {
    "sber": "SBER",
    "vtb": "VTBR",
    "tbank": "T",
    "gazp": "GAZP",
    "moex": "MOEX",
}
INDEX_SECIDS = {
    "imoex": ("IMOEX", "Индекс МосБиржи (IMOEX)"),
    "rgbi": ("RGBI", "Индекс гособлигаций RGBI"),
}

COINGECKO_IDS = {
    "bitcoin": ("bitcoin", "Bitcoin (BTC), USD"),
    "ethereum": ("ethereum", "Ethereum (ETH), USD"),
}

FRED_SERIES = {
    "fed": ("DGS10", "UST 10Y yield, %"),
    "inflation": ("CPIAUCSL", "US CPI index"),
}


# --------------------------------------------------------------------------
# Pure parsers (offline-testable)
# --------------------------------------------------------------------------

def _downsample(labels: Sequence[str], values: Sequence[float], limit: int = MAX_SERIES_POINTS) -> Tuple[List[str], List[float]]:
    pairs = [(str(l), float(v)) for l, v in zip(labels, values) if v is not None]
    if not pairs:
        return [], []
    if len(pairs) <= limit:
        return [p[0] for p in pairs], [p[1] for p in pairs]
    step = (len(pairs) - 1) / (limit - 1)
    picked = [pairs[round(i * step)] for i in range(limit)]
    return [p[0] for p in picked], [p[1] for p in picked]


def _short_date(raw: str) -> str:
    text = str(raw or "").strip()
    match = re.match(r"(\d{4})-(\d{2})-(\d{2})", text)
    if match:
        return f"{match.group(3)}.{match.group(2)}"
    match = re.match(r"(\d{2})\.(\d{2})\.(\d{4})", text)
    if match:
        return f"{match.group(1)}.{match.group(2)}"
    return text[:10]


def parse_moex_candles(payload: Dict[str, Any]) -> Tuple[List[str], List[float]]:
    """Parse MOEX ISS candles response {candles: {columns: [...], data: [...]}}."""
    block = (payload or {}).get("candles") or {}
    columns = [str(c).lower() for c in (block.get("columns") or [])]
    rows = block.get("data") or []
    if not columns or not rows:
        return [], []
    try:
        close_idx = columns.index("close")
    except ValueError:
        close_idx = columns.index("value") if "value" in columns else len(columns) - 1
    begin_idx = columns.index("begin") if "begin" in columns else 0
    labels = [str(row[begin_idx])[:10] for row in rows]
    values = [float(row[close_idx]) for row in rows if row[close_idx] not in (None, "")]
    labels = labels[: len(values)]
    return _downsample([_short_date(x) for x in labels], values)


def parse_fred_csv(text: str) -> Tuple[List[str], List[float]]:
    """Parse fredgraph.csv (observation_date/date,value) skipping '.' gaps."""
    reader = csv.reader(io.StringIO(text or ""))
    labels: List[str] = []
    values: List[float] = []
    for row in reader:
        if len(row) < 2:
            continue
        try:
            value = float(row[1])
        except (TypeError, ValueError):
            continue
        labels.append(_short_date(row[0]))
        values.append(value)
    return _downsample(labels, values)


def parse_cbr_xml(text: str) -> Dict[str, float]:
    """Parse CBR XML_daily (CharCode -> Value adjusted by Nominal)."""
    result: Dict[str, float] = {}
    try:
        root = ET.fromstring(text.encode("utf-8") if isinstance(text, str) else text)
    except ET.ParseError:
        return result
    for valute in root.findall(".//Valute"):
        code = (valute.findtext("CharCode") or "").strip().upper()
        nominal_raw = (valute.findtext("Nominal") or "1").replace(",", ".").strip()
        value_raw = (valute.findtext("Value") or "").replace(",", ".").replace("\xa0", "").strip()
        try:
            result[code] = float(value_raw) / max(float(nominal_raw), 1.0)
        except ValueError:
            continue
    return result


def parse_cbr_key_rate(xml_text: str) -> Tuple[List[str], List[float]]:
    """Parse CBR DailyInfo KeyRate XML (KeyRate* nodes with DT/Rate)."""
    labels: List[str] = []
    values: List[float] = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return [], []
    for node in root.iter():
        tag = node.tag.split("}")[-1]
        if tag.lower() not in ("kr", "keyrate", "keyrateitem"):
            continue
        dt = None
        rate = None
        for child in node:
            ctag = child.tag.split("}")[-1].lower()
            if ctag in ("dt", "date", "d"):
                dt = child.text
            elif ctag in ("rate", "value", "v"):
                rate = child.text
        if dt and rate:
            try:
                values.append(float(str(rate).replace(",", ".")))
                labels.append(str(dt)[:10])
            except ValueError:
                continue
    return _downsample(labels, values)


def parse_sec_companyfacts(payload: Dict[str, Any], tags: Optional[Sequence[str]] = None) -> Tuple[List[str], List[float]]:
    facts = ((payload or {}).get("facts") or {}).get("us-gaap") or {}
    preferred = list(tags or [
        "Revenues",
        "RevenueFromContractWithCustomerExcludingAssessedTax",
        "RevenueFromContractWithCustomerIncludingAssessedTax",
    ])
    chosen_tag = next((tag for tag in preferred if tag in facts), None)
    if not chosen_tag:
        return [], []
    units = facts[chosen_tag].get("units") or {}
    points = units.get("USD") or next(iter(units.values()), []) if units else []
    # dedupe comparative periods by (form, fy, fp, end), keep latest filed
    best: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
    for point in points:
        if not isinstance(point, dict):
            continue
        key = (
            str(point.get("form") or ""),
            str(point.get("fy") or ""),
            str(point.get("fp") or ""),
            str(point.get("end") or ""),
        )
        filed = str(point.get("filed") or "")
        previous = best.get(key)
        if previous is None or filed > str(previous.get("filed") or ""):
            best[key] = point
    quarterly = [
        p for p in best.values()
        if p.get("fp") in ("Q1", "Q2", "Q3", "Q4") and p.get("start") and p.get("end")
    ]
    quarterly.sort(key=lambda p: str(p.get("end") or ""))
    selected = quarterly[-MAX_SERIES_POINTS:]
    labels = [str(p.get("end") or "") for p in selected]
    values = [float(p.get("val") or 0) / 1e9 for p in selected]
    return labels, values


def parse_coingecko_market_chart(payload: Dict[str, Any]) -> Tuple[List[str], List[float]]:
    prices = (payload or {}).get("prices") or []
    labels: List[str] = []
    values: List[float] = []
    for item in prices:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            continue
        try:
            dt = datetime.fromtimestamp(float(item[0]) / 1000.0, tz=timezone.utc)
            labels.append(dt.strftime("%d.%m"))
            values.append(float(item[1]))
        except (TypeError, ValueError, OverflowError, OSError):
            continue
    return _downsample(labels, values)


def parse_finnhub_quote(payload: Dict[str, Any]) -> Optional[float]:
    try:
        value = float((payload or {}).get("c"))
    except (TypeError, ValueError):
        return None
    return value if value > 0 else None


def parse_cryptopanic_fear_greed(payload: Dict[str, Any]) -> Tuple[List[str], List[float]]:
    data = (payload or {}).get("data") or []
    labels: List[str] = []
    values: List[float] = []
    for point in data[-MAX_SERIES_POINTS:]:
        if not isinstance(point, dict):
            continue
        labels.append(str(point.get("value_classification") or point.get("timestamp") or "")[:12])
        try:
            values.append(float(point.get("value")))
        except (TypeError, ValueError):
            continue
    return _downsample(labels, values)


# --------------------------------------------------------------------------
# Network fetchers (each isolated; a failure never stops others)
# --------------------------------------------------------------------------

def _session() -> requests.Session:
    session = requests.Session()
    session.headers.update({"User-Agent": USER_AGENT, "Accept": "application/json, text/csv, */*"})
    return session


def fetch_moex_candles(session: requests.Session, secid: str, is_index: bool = False, days: int = 30) -> Tuple[List[str], List[float]]:
    date_from = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%d")
    if is_index:
        url = f"https://iss.moex.com/iss/engines/stock/markets/index/boards/SNDX/securities/{secid}/candles.json"
    else:
        url = f"https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/{secid}/candles.json"
    response = session.get(url, params={"interval": 24, "from": date_from, "iss.meta": "off"}, timeout=HTTP_TIMEOUT)
    response.raise_for_status()
    return parse_moex_candles(response.json())


def fetch_cbr_rates(session: requests.Session) -> Dict[str, float]:
    response = session.get("https://www.cbr.ru/scripts/XML_daily.asp", timeout=HTTP_TIMEOUT)
    response.raise_for_status()
    encoding = response.encoding or "windows-1251"
    text = response.content.decode(encoding, errors="replace")
    return parse_cbr_xml(text)


def fetch_cbr_key_rate(session: requests.Session, years: int = 1) -> Tuple[List[str], List[float]]:
    date_from = (datetime.now(timezone.utc) - timedelta(days=365 * years)).strftime("%Y%m%d")
    date_to = datetime.now(timezone.utc).strftime("%Y%m%d")
    soap = f"""<?xml version="1.0" encoding="utf-8"?>
<soap12:Envelope xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">
  <soap12:Body>
    <KeyRateXML xmlns="http://web.cbr.ru/">
      <fromDate>{date_from}</fromDate>
      <ToDate>{date_to}</ToDate>
    </KeyRateXML>
  </soap12:Body>
</soap12:Envelope>"""
    response = session.post(
        "https://www.cbr.ru/DailyInfoWebServ/DailyInfo.asmx",
        data=soap.encode("utf-8"),
        headers={"Content-Type": "application/soap+xml; charset=utf-8"},
        timeout=HTTP_TIMEOUT,
    )
    response.raise_for_status()
    return parse_cbr_key_rate(response.text)


def fetch_fred_csv(session: requests.Session, series_id: str) -> Tuple[List[str], List[float]]:
    response = session.get(
        "https://fred.stlouisfed.org/graph/fredgraph.csv",
        params={"id": series_id},
        timeout=HTTP_TIMEOUT,
    )
    response.raise_for_status()
    return parse_fred_csv(response.text)


def fetch_sec_facts(session: requests.Session, ticker: str) -> Tuple[List[str], List[float]]:
    cik = TICKER_TO_CIK.get(ticker.upper())
    if not cik:
        return [], []
    response = session.get(
        f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json",
        headers={"User-Agent": SEC_UA},
        timeout=HTTP_TIMEOUT,
    )
    response.raise_for_status()
    return parse_sec_companyfacts(response.json())


def fetch_coingecko(session: requests.Session, coin_id: str, days: int = 30) -> Tuple[List[str], List[float]]:
    headers: Dict[str, str] = {}
    key = os.environ.get("COINGECKO_API_KEY", "").strip()
    if key:
        headers["x-cg-demo-api-key"] = key
    response = session.get(
        f"https://api.coingecko.com/api/v3/coins/{coin_id}/market_chart",
        params={"vs_currency": "usd", "days": days},
        headers=headers,
        timeout=HTTP_TIMEOUT,
    )
    response.raise_for_status()
    return parse_coingecko_market_chart(response.json())


def detect_market_entities(text: str) -> List[str]:
    lowered = (text or "").lower()
    found: List[str] = []
    checks = {
        "bitcoin": ("bitcoin", "btc", "биткоин", "биткойн"),
        "ethereum": ("ethereum", "eth", "эфириум"),
        "sber": ("сбер", "sber"),
        "vtb": ("втб", "vtb"),
        "tbank": ("т-банк", "тинькофф", "tbank"),
        "nvda": ("nvidia", "нвидиа", "nvda"),
        "aapl": ("apple", "aapl", "эпл"),
        "coin": ("coinbase", "coin "),
        "fed": ("фрс", "federal reserve", "ставка фрс"),
        "cbr": ("цб рф", "банк россии", "ключевая ставка", "цб"),
        "inflation": ("инфляция", "cpi"),
        "imoex": ("imoex", "мосбиржа", "индекс мосбиржи"),
        "rgbi": ("rgbi", "офз", "гособлигации"),
        "usdrub": ("usd/rub", "доллар", "курс доллара"),
        "cnyrub": ("cny/rub", "юань", "курс юаня"),
    }
    for key, needles in checks.items():
        if any(needle in lowered for needle in needles):
            found.append(key)
    return found


def enrich(text: str, config: Optional[Dict[str, Any]] = None, fetch: bool = True) -> Dict[str, Any]:
    """Return live market series and facts relevant to text.

    Never raises on network errors: failed sources are logged in `errors`.
    """
    entities = detect_market_entities(text)
    result: Dict[str, Any] = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "entities": entities,
        "series": [],
        "facts": {},
        "errors": [],
    }
    if not entities or not fetch:
        return result
    session = _session()
    errors: List[str] = result["errors"]

    def add_series(source: str, symbol: str, title: str, unit: str, labels: List[str], values: List[float]) -> None:
        if len(values) >= 3 and len(labels) == len(values):
            result["series"].append(
                {
                    "source": source,
                    "symbol": symbol,
                    "title": title,
                    "unit": unit,
                    "labels": labels,
                    "values": values,
                }
            )

    for entity in entities:
        if len(result["series"]) >= 4:
            break
        try:
            if entity in COINGECKO_IDS:
                coin_id, title = COINGECKO_IDS[entity]
                labels, values = fetch_coingecko(session, coin_id)
                add_series("coingecko", coin_id.upper(), title, "USD", labels, values)
            elif entity in MOEX_SECIDS:
                secid = MOEX_SECIDS[entity]
                labels, values = fetch_moex_candles(session, secid)
                add_series("moex_iss", secid, f"{secid}, цена акции (MOEX)", "RUB", labels, values)
            elif entity in INDEX_SECIDS:
                secid, title = INDEX_SECIDS[entity]
                labels, values = fetch_moex_candles(session, secid, is_index=True)
                add_series("moex_iss", secid, title, "points", labels, values)
            elif entity in ("nvda", "aapl", "coin"):
                ticker = entity.upper()
                labels, values = fetch_sec_facts(session, ticker)
                add_series("sec_edgar", ticker, f"{ticker}, квартальная выручка (SEC XBRL)", "B USD", labels, values)
            elif entity == "fed":
                series_id, title = FRED_SERIES["fed"]
                labels, values = fetch_fred_csv(session, series_id)
                add_series("fred", series_id, title, "%", labels, values)
            elif entity == "inflation":
                series_id, title = FRED_SERIES["inflation"]
                labels, values = fetch_fred_csv(session, series_id)
                add_series("fred", series_id, title, "index", labels, values)
            elif entity == "cbr":
                labels, values = fetch_cbr_key_rate(session)
                add_series("cbr", "KEYRATE", "Ключевая ставка ЦБ РФ", "%", labels, values)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{entity}:{type(exc).__name__}")
            log.warning("Enrichment failed for %s: %s", entity, type(exc).__name__)
        time.sleep(0.2)

    try:
        rates = fetch_cbr_rates(session)
        if "usdrub" in entities and "USD" in rates:
            result["facts"]["USD_RUB"] = round(rates["USD"], 4)
        if "cnyrub" in entities and "CNY" in rates:
            result["facts"]["CNY_RUB"] = round(rates["CNY"], 4)
    except Exception as exc:  # noqa: BLE001
        errors.append(f"cbr_rates:{type(exc).__name__}")

    finnhub_key = os.environ.get("FINNHUB_API_KEY", "").strip()
    if finnhub_key:
        for ticker in ("NVDA", "AAPL", "COIN"):
            if ticker.lower() in entities or ticker == "NVDA":
                try:
                    response = session.get(
                        "https://finnhub.io/api/v1/quote",
                        params={"symbol": ticker, "token": finnhub_key},
                        timeout=HTTP_TIMEOUT,
                    )
                    response.raise_for_status()
                    price = parse_finnhub_quote(response.json())
                    if price is not None:
                        result["facts"][f"{ticker}_PRICE"] = price
                except Exception as exc:  # noqa: BLE001
                    errors.append(f"finnhub_{ticker}:{type(exc).__name__}")
                break
    return result


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", datefmt="%H:%M:%S")
    parser = argparse.ArgumentParser(description="Enrich FinAl cluster with live market data")
    parser.add_argument("--text", default="")
    parser.add_argument("--candidates", default=str(Path(tempfile.gettempdir()) / "fintech_candidates.json"))
    parser.add_argument("--cluster-id", default=None)
    parser.add_argument("--output", default=str(Path(tempfile.gettempdir()) / "fintech_enrichment.json"))
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()

    text = args.text
    if args.candidates and Path(args.candidates).exists():
        try:
            payload = json.loads(Path(args.candidates).read_text(encoding="utf-8"))
            clusters = payload.get("clusters") if isinstance(payload, dict) else None
            if clusters:
                if args.cluster_id:
                    selected = [c for c in clusters if c.get("cluster_id") == args.cluster_id]
                else:
                    selected = sorted(clusters, key=lambda c: int(c.get("signal_score") or 0), reverse=True)[:1]
                if selected:
                    text = (text + " " + str(selected[0].get("combined_text") or selected[0].get("title") or "")).strip()
        except (OSError, json.JSONDecodeError):
            pass
    result = enrich(text, fetch=not args.offline)
    Path(args.output).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info("Enrichment: %d series, %d facts, %d errors", len(result["series"]), len(result["facts"]), len(result["errors"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
