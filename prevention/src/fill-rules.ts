import Big from 'big.js';
import type { LimitOrder } from './evaluate-fill.ts';

const Decimal = Big();
Decimal.strict = true;

export const DEFAULT_MAX_QUOTE_AGE_MS = 2_000;

export function validateMaxQuoteAge(maxQuoteAgeMs: number): void {
  if (!Number.isFinite(maxQuoteAgeMs) || maxQuoteAgeMs < 0) {
    throw new RangeError('Maximum quote age must be finite and nonnegative');
  }
}

export function isQuoteFresh(timestampMs: number, atMs: number, maxQuoteAgeMs: number): boolean {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(atMs)) return false;
  const ageMs = atMs - timestampMs;
  return ageMs >= 0 && ageMs <= maxQuoteAgeMs;
}

export function readOrderAmounts(order: LimitOrder) {
  const remaining = new Decimal(order.remainingQuantity);
  const limitPrice = new Decimal(order.limitPrice);
  if (remaining.lt('0') || limitPrice.lte('0')) {
    throw new RangeError('Order quantity must be nonnegative and limit price must be positive');
  }
  return { remaining, limitPrice };
}

export function readQuoteAmounts(level: { price: string; quantity: string }) {
  const price = new Decimal(level.price);
  const quantity = new Decimal(level.quantity);
  if (price.lte('0') || quantity.lt('0')) {
    throw new RangeError('Quote price must be positive and quantity must be nonnegative');
  }
  return { price, quantity };
}

export function matchesLimit(side: LimitOrder['side'], price: Big, limitPrice: Big): boolean {
  return side === 'BUY' ? price.lte(limitPrice) : price.gte(limitPrice);
}

export function minQuantity(first: Big, second: Big): Big {
  return first.lte(second) ? first : second;
}
