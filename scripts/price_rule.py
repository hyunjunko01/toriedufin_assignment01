"""Check fill prices against the buffered range of nearby trades."""

from decimal import Decimal, localcontext
from typing import Optional


PRICE_OUTSIDE_RANGE = "PRICE_OUTSIDE_RANGE"
_LOWER_MULTIPLIER = Decimal("0.9995")
_UPPER_MULTIPLIER = Decimal("1.0005")


def check_price(price: Decimal, low: Decimal, high: Decimal) -> Optional[str]:
    """Return the reason code when price falls outside the buffered candle range."""
    with localcontext() as context:
        # Allow for all five multiplier digits so both bounds stay exact.
        context.prec = max(len(low.as_tuple().digits), len(high.as_tuple().digits)) + 5
        lower_bound = low * _LOWER_MULTIPLIER
        upper_bound = high * _UPPER_MULTIPLIER

    if price < lower_bound or price > upper_bound:
        return PRICE_OUTSIDE_RANGE
    return None
