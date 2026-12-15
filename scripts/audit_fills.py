"""Replay the December 1, 2026 KST fills against Upbit second candles."""

import argparse
import csv
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, localcontext
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Optional, Sequence

if __package__:
    from .price_rule import check_price
    from .quantity_rule import check_quantity
    from .upbit_candles import AUDIT_END, AUDIT_START, Candle, MarketCandles, fetch_candles
else:
    from price_rule import check_price
    from quantity_rule import check_quantity
    from upbit_candles import AUDIT_END, AUDIT_START, Candle, MarketCandles, fetch_candles


_PROJECT_ROOT = Path(__file__).resolve().parents[1]
_INPUT_FIELDS = ("fill_id", "executed_at", "market", "price", "quantity")
_WINDOW_CHOICES = (11, 21, 31, 61)
_DEFAULT_PRICE_WINDOW = 11
_DEFAULT_QUANTITY_WINDOW = 11
# AUDIT_START and AUDIT_END already include five seconds beyond each day boundary.
_EXTRA_REPLAY_PADDING = timedelta(seconds=_WINDOW_CHOICES[-1] // 2 - 5)
_FLAGGED = "Flagged"
_PASSED = "No rule triggered"
_REVIEW = "Review"
_UNASSESSED = "Unassessed"


@dataclass(frozen=True)
class Fill:
    fill_id: str
    second: datetime
    market: str
    price: Decimal
    quantity: Decimal


def _fill_second(value: str) -> datetime:
    # Older Python versions accept only three or six fractional digits.
    timestamp = re.sub(
        r"([T ]\d{2}:\d{2}:\d{2})[.,](\d+)",
        lambda match: f"{match[1]}.{match[2][:6].ljust(6, '0')}",
        value.replace("Z", "+00:00"),
    )
    executed_at = datetime.fromisoformat(timestamp)
    if executed_at.utcoffset() is None:
        raise ValueError("executed_at must include a UTC offset")
    return executed_at.astimezone(timezone.utc).replace(microsecond=0)


def _read_fills(path: Path) -> list[Fill]:
    with path.open(encoding="utf-8-sig", newline="") as source:
        reader = csv.DictReader(source)
        missing = [field for field in _INPUT_FIELDS if field not in (reader.fieldnames or ())]
        if missing:
            raise ValueError(f"{path} is missing required CSV columns {', '.join(missing)}")

        fills = []
        for row in reader:
            try:
                if not all(row[field] for field in _INPUT_FIELDS):
                    raise ValueError("A required field is empty")
                second = _fill_second(row["executed_at"])
                price, quantity = Decimal(row["price"]), Decimal(row["quantity"])
                if not price.is_finite() or not quantity.is_finite():
                    raise ValueError("price and quantity must be finite")
            except (ValueError, InvalidOperation) as error:
                raise ValueError(f"{path}, line {reader.line_num}: {error}") from error
            fills.append(Fill(row["fill_id"], second, row["market"], price, quantity))
    return fills


def _validate_window(window_seconds: int, rule_name: str) -> None:
    if window_seconds not in _WINDOW_CHOICES:
        raise ValueError(f"{rule_name} window must be one of {_WINDOW_CHOICES} seconds")


def _window_bounds(second: datetime, window_seconds: int) -> tuple[datetime, datetime]:
    radius = window_seconds // 2
    return second - timedelta(seconds=radius), second + timedelta(seconds=radius + 1)


def _total_volume(window: tuple[Candle, ...]) -> Decimal:
    volumes = [candle.volume for candle in window]
    with localcontext() as context:
        # Keep room for every decimal place and any carry from summing the candles.
        highest_place = max(volume.adjusted() for volume in volumes)
        lowest_place = min(volume.as_tuple().exponent for volume in volumes)
        context.prec = highest_place - lowest_place + 1 + len(str(len(volumes)))
        return sum(volumes, Decimal(0))


def classify_fill(
    fill: Fill,
    market_candles: Optional[MarketCandles],
    *,
    price_window_seconds: int = _DEFAULT_PRICE_WINDOW,
    quantity_window_seconds: int = _DEFAULT_QUANTITY_WINDOW,
) -> tuple[str, list[str]]:
    """Classify a fill using each rule's primary candle window."""
    _validate_window(price_window_seconds, "Price")
    _validate_window(quantity_window_seconds, "Quantity")
    if market_candles is None:
        return _UNASSESSED, []

    price_window = market_candles.window(*_window_bounds(fill.second, price_window_seconds))
    quantity_window = price_window
    if quantity_window_seconds != price_window_seconds:
        quantity_window = market_candles.window(*_window_bounds(fill.second, quantity_window_seconds))

    price_reason = None
    if price_window:
        low = min(candle.low for candle in price_window)
        high = max(candle.high for candle in price_window)
        price_reason = check_price(fill.price, low, high)

    quantity_reason = None
    if quantity_window:
        quantity_reason = check_quantity(fill.quantity, _total_volume(quantity_window))

    reasons = [reason for reason in (price_reason, quantity_reason) if reason is not None]
    if reasons:
        return _FLAGGED, reasons
    if price_window is None or quantity_window is None:
        return _UNASSESSED, []
    if not price_window or not quantity_window:
        return _REVIEW, []
    return _PASSED, []


def _write_flags(path: Path, flagged: list[tuple[str, str]]) -> None:
    temporary_path = None
    try:
        with NamedTemporaryFile(mode="w", encoding="utf-8", newline="", dir=path.parent, delete=False) as output:
            temporary_path = Path(output.name)
            writer = csv.writer(output)
            writer.writerow(("fill_id", "reason"))
            writer.writerows(flagged)
        temporary_path.replace(path)
        temporary_path = None
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)


def audit_fills(
    input_path: Path,
    output_path: Path,
    *,
    price_window_seconds: int = _DEFAULT_PRICE_WINDOW,
    quantity_window_seconds: int = _DEFAULT_QUANTITY_WINDOW,
) -> dict[str, int]:
    """Write flagged rows in input order and return the four outcome counts."""
    if input_path.resolve() == output_path.resolve():
        raise ValueError("The input and output paths must differ")
    _validate_window(price_window_seconds, "Price")
    _validate_window(quantity_window_seconds, "Quantity")

    fills = _read_fills(input_path)
    markets = dict.fromkeys(fill.market for fill in fills)
    candles_by_market = {}
    if markets:
        candles_by_market = fetch_candles(
            markets, AUDIT_START - _EXTRA_REPLAY_PADDING, AUDIT_END + _EXTRA_REPLAY_PADDING
        )
    for market, candles in candles_by_market.items():
        if candles.issue:
            print(f"{market} — {candles.issue}", file=sys.stderr)

    counts = dict.fromkeys((_FLAGGED, _PASSED, _REVIEW, _UNASSESSED), 0)
    flagged = []
    for fill in fills:
        outcome, reasons = classify_fill(
            fill,
            candles_by_market.get(fill.market),
            price_window_seconds=price_window_seconds,
            quantity_window_seconds=quantity_window_seconds,
        )
        counts[outcome] += 1
        if reasons:
            flagged.append((fill.fill_id, "|".join(reasons)))

    if sum(counts.values()) != len(fills) or counts[_FLAGGED] != len(flagged):
        raise RuntimeError("The outcome counts and flagged rows do not reconcile with the input")
    if fills and counts[_UNASSESSED] == len(fills):
        raise RuntimeError(f"Audit failed because all {len(fills):,} fills are Unassessed")
    _write_flags(output_path, flagged)
    return counts


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", type=Path, default=_PROJECT_ROOT / "data" / "fills.csv", help="input fills CSV")
    parser.add_argument("--output", type=Path, default=_PROJECT_ROOT / "flagged.csv", help="output flags CSV")
    parser.add_argument(
        "--price-window-seconds",
        type=int,
        choices=_WINDOW_CHOICES,
        default=_DEFAULT_PRICE_WINDOW,
        help="primary price window in seconds (defaults to %(default)s)",
    )
    parser.add_argument(
        "--quantity-window-seconds",
        type=int,
        choices=_WINDOW_CHOICES,
        default=_DEFAULT_QUANTITY_WINDOW,
        help="primary quantity window in seconds (defaults to %(default)s)",
    )
    args = parser.parse_args(argv)
    try:
        counts = audit_fills(
            args.input,
            args.output,
            price_window_seconds=args.price_window_seconds,
            quantity_window_seconds=args.quantity_window_seconds,
        )
    except (OSError, ValueError, RuntimeError, csv.Error) as error:
        parser.exit(1, f"{error}\n")

    for outcome, count in counts.items():
        print(f"{outcome:<18} {count:>6,}")
    print(f"{'Total':<18} {sum(counts.values()):>6,}")
    print(f"Wrote {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
