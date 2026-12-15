"""Check fill quantities against the total volume of nearby trades."""

from decimal import Decimal
from typing import Optional


QUANTITY_EXCEEDS_VOLUME = "QUANTITY_EXCEEDS_VOLUME"
CUMULATIVE_QUANTITY_EXCEEDS_VOLUME = "CUMULATIVE_QUANTITY_EXCEEDS_VOLUME"


def check_quantity(quantity: Decimal, volume: Decimal) -> Optional[str]:
    """Return the reason code when the fill exceeds the window's traded volume."""
    if quantity > volume:
        return QUANTITY_EXCEEDS_VOLUME
    return None


def check_cumulative_quantity(total_quantity: Decimal, volume: Decimal, fill_count: int) -> Optional[str]:
    """Return the reason code when at least two fills collectively exceed traded volume."""
    if fill_count >= 2 and total_quantity > volume:
        return CUMULATIVE_QUANTITY_EXCEEDS_VOLUME
    return None
