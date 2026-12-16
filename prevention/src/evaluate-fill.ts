import Big from 'big.js';

type Market = 'KRW-BTC' | 'KRW-ETH';
type Side = 'BUY' | 'SELL';

export interface LimitOrder {
  market: Market;
  side: Side;
  limitPrice: string;
  remainingQuantity: string;
}

export interface QuoteLevel {
  market: Market;
  side: Side;
  price: string;
  quantity: string;
  timestampMs: number;
}

type HoldReason = 'no_quote' | 'quote_mismatch' | 'quote_outside_validity_window'
  | 'invalid_quote' | 'limit_price_not_met' | 'no_available_quantity';

export type FillDecision =
  | { fill: { price: string; quantity: string }; pendingQuantity: string }
  | { fill: null; pendingQuantity: string; reason: HoldReason };

const Decimal = Big();
Decimal.strict = true;
const DEFAULT_MAX_QUOTE_AGE_MS = 2_000;

/** Evaluates one bid or ask using the caller's timestamp in milliseconds. */
export function evaluateFill(
  order: LimitOrder,
  quote: QuoteLevel | null | undefined,
  evaluatedAtMs: number,
  maxQuoteAgeMs = DEFAULT_MAX_QUOTE_AGE_MS,
): FillDecision {
  if (!Number.isFinite(maxQuoteAgeMs) || maxQuoteAgeMs < 0) {
    throw new RangeError('Maximum quote age must be finite and nonnegative');
  }

  const remaining = new Decimal(order.remainingQuantity);
  const limitPrice = new Decimal(order.limitPrice);
  if (remaining.lt('0') || limitPrice.lte('0')) {
    throw new RangeError('Order quantity must be nonnegative and limit price must be positive');
  }

  const hold = (reason: HoldReason): FillDecision => ({
    fill: null, pendingQuantity: remaining.toFixed(), reason,
  });
  if (!quote) return hold('no_quote');
  const oppositeSide = order.side === 'BUY' ? 'SELL' : 'BUY';
  if (quote.market !== order.market || quote.side !== oppositeSide) return hold('quote_mismatch');

  if (!Number.isFinite(evaluatedAtMs) || !Number.isFinite(quote.timestampMs)) {
    return hold('quote_outside_validity_window');
  }

  const ageMs = evaluatedAtMs - quote.timestampMs;
  if (ageMs < 0 || ageMs > maxQuoteAgeMs) {
    return hold('quote_outside_validity_window');
  }

  let price: Big;
  let available: Big;
  try {
    price = new Decimal(quote.price);
    available = new Decimal(quote.quantity);
  } catch {
    return hold('invalid_quote');
  }
  if (price.lte('0') || available.lt('0')) return hold('invalid_quote');
  if (order.side === 'BUY' ? price.gt(limitPrice) : price.lt(limitPrice)) {
    return hold('limit_price_not_met');
  }
  if (remaining.eq('0') || available.eq('0')) return hold('no_available_quantity');

  const quantity = remaining.lte(available) ? remaining : available;
  return {
    fill: { price: price.toFixed(), quantity: quantity.toFixed() },
    pendingQuantity: remaining.minus(quantity).toFixed(),
  };
}
