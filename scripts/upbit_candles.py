"""Fetch and index Upbit second candles for the historical fill audit."""

import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from http.client import HTTPException
from time import sleep
from typing import Iterable, Optional
from urllib.parse import urlencode
from urllib.request import urlopen


AUDIT_MARKETS = ("KRW-BTC", "KRW-ETH")
AUDIT_START = datetime(2026, 11, 30, 14, 59, 55, tzinfo=timezone.utc)
AUDIT_END = datetime(2026, 12, 1, 15, 0, 5, tzinfo=timezone.utc)
_ENDPOINT = "https://api.upbit.com/v1/candles/seconds"
_PAGE_SIZE = 200
_SECOND = timedelta(seconds=1)


@dataclass(frozen=True)
class Candle:
    low: Decimal
    high: Decimal
    volume: Decimal


@dataclass(frozen=True)
class MarketCandles:
    by_second: dict[datetime, Candle]
    coverage: Optional[tuple[datetime, datetime]]
    issue: Optional[str] = None

    def window(self, start: datetime, end: datetime) -> Optional[tuple[Candle, ...]]:
        """Return candles in [start, end), or None if coverage is incomplete.

        An empty tuple means the entire window was verified and had no trades.
        """
        start, end = _utc_interval(start, end)
        if self.coverage is None:
            return None
        covered_start, covered_end = self.coverage
        if start < covered_start or end > covered_end:
            return None
        seconds = (start + offset * _SECOND for offset in range((end - start) // _SECOND))
        return tuple(self.by_second[second] for second in seconds if second in self.by_second)


def _utc_interval(start: datetime, end: datetime) -> tuple[datetime, datetime]:
    if start.utcoffset() is None or end.utcoffset() is None:
        raise ValueError("Interval bounds must include a UTC offset")
    start, end = start.astimezone(timezone.utc), end.astimezone(timezone.utc)
    if start >= end or start.microsecond or end.microsecond:
        raise ValueError("Expected increasing interval bounds on whole seconds")
    return start, end


def _fetch_page(market: str, cursor: datetime) -> dict[datetime, Candle]:
    query = urlencode({"market": market, "to": cursor.strftime("%Y-%m-%dT%H:%M:%SZ"), "count": _PAGE_SIZE})
    with urlopen(f"{_ENDPOINT}?{query}", timeout=15) as response:
        rows = json.load(response, parse_float=Decimal, parse_int=Decimal)
    if not isinstance(rows, list) or len(rows) > _PAGE_SIZE:
        raise ValueError("Expected a list of at most 200 candles")

    page = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("market") != market:
            raise ValueError(f"Expected a candle for {market}")
        second = datetime.strptime(row["candle_date_time_utc"], "%Y-%m-%dT%H:%M:%S").replace(
            tzinfo=timezone.utc
        )
        if second >= cursor or second in page:
            raise ValueError("Page contains a duplicate or violates the exclusive cursor")
        low, high, volume = row["low_price"], row["high_price"], row["candle_acc_trade_volume"]
        if not all(isinstance(value, Decimal) and value.is_finite() for value in (low, high, volume)):
            raise ValueError("Expected finite candle prices and volume")
        if low > high or volume <= 0:
            raise ValueError("Invalid candle price range or volume")
        page[second] = Candle(low, high, volume)
    return page


def fetch_candles(
    markets: Iterable[str] = AUDIT_MARKETS,
    start: datetime = AUDIT_START,
    end: datetime = AUDIT_END,
) -> dict[str, MarketCandles]:
    """Fetch each distinct market over [start, end), preserving any verified suffix."""
    start, end = _utc_interval(start, end)
    completed_end = min(end, datetime.now(timezone.utc).replace(microsecond=0))
    results = {}
    for market in dict.fromkeys(markets):
        by_second = {}
        cursor = completed_end
        issue = "Interval includes unfinished seconds" if end > completed_end else None
        while cursor > start:
            try:
                page = _fetch_page(market, cursor)
            except (OSError, HTTPException, ValueError, TypeError, KeyError, InvalidOperation) as error:
                issue = f"Upbit request before {cursor.isoformat()} failed: {error}"
                break
            if not page:
                # An empty page can also mean the remaining history is unavailable.
                issue = f"No older candles returned before {cursor.isoformat()}"
                break
            by_second.update((second, candle) for second, candle in page.items() if second >= start)
            cursor = min(page)
            # Short pages alone do not prove that the remaining seconds are covered.
            sleep(0.12)  # Upbit allows 10 requests per second in the shared candle group.

        coverage = (max(start, cursor), completed_end) if cursor < completed_end else None
        results[market] = MarketCandles(by_second, coverage, issue)
    return results
