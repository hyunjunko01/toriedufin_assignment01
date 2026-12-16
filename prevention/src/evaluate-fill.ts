import {
  DEFAULT_MAX_QUOTE_AGE_MS, isQuoteFresh, matchesLimit, minQuantity,
  readOrderAmounts, readQuoteAmounts, validateMaxQuoteAge,
} from './fill-rules.ts';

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

export interface Fill {
  price: string;
  quantity: string;
}

type HoldReason = 'no_quote' | 'quote_mismatch' | 'quote_outside_validity_window'
  | 'invalid_quote' | 'limit_price_not_met' | 'no_available_quantity';

export type FillDecision =
  | { fill: Fill; pendingQuantity: string }
  | { fill: null; pendingQuantity: string; reason: HoldReason };

/** Evaluates one bid or ask using the caller's timestamp in milliseconds. */
export function evaluateFill(
  order: LimitOrder,
  quote: QuoteLevel | null | undefined,
  evaluatedAtMs: number,
  maxQuoteAgeMs = DEFAULT_MAX_QUOTE_AGE_MS,
): FillDecision {
  validateMaxQuoteAge(maxQuoteAgeMs);
  const { remaining, limitPrice } = readOrderAmounts(order);

  const hold = (reason: HoldReason): FillDecision => ({
    fill: null, pendingQuantity: remaining.toFixed(), reason,
  });
  if (!quote) return hold('no_quote');
  const oppositeSide = order.side === 'BUY' ? 'SELL' : 'BUY';
  if (quote.market !== order.market || quote.side !== oppositeSide) return hold('quote_mismatch');

  if (!isQuoteFresh(quote.timestampMs, evaluatedAtMs, maxQuoteAgeMs)) {
    return hold('quote_outside_validity_window');
  }

  let amounts: ReturnType<typeof readQuoteAmounts>;
  try {
    amounts = readQuoteAmounts(quote);
  } catch {
    return hold('invalid_quote');
  }
  const { price, quantity: available } = amounts;
  if (!matchesLimit(order.side, price, limitPrice)) {
    return hold('limit_price_not_met');
  }
  if (remaining.eq('0') || available.eq('0')) return hold('no_available_quantity');

  const quantity = minQuantity(remaining, available);
  return {
    fill: { price: price.toFixed(), quantity: quantity.toFixed() },
    pendingQuantity: remaining.minus(quantity).toFixed(),
  };
}
