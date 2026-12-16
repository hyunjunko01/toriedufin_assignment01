import type { OrderBookSnapshot } from './order-book.ts';

export const UPBIT_MARKETS = ['KRW-BTC', 'KRW-ETH'] as const;

const decoder = new TextDecoder('utf-8', { fatal: true });

class JsonNumber {
  readonly source: string;

  constructor(source: string) {
    this.source = source;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMarket(value: unknown): value is OrderBookSnapshot['market'] {
  return UPBIT_MARKETS.some((market) => market === value);
}

/** Reads the DEFAULT Upbit format and preserves the original numeric text of each level. */
export function parseUpbitOrderBook(frame: unknown): OrderBookSnapshot | undefined {
  if (typeof frame !== 'string' && !(frame instanceof ArrayBuffer)) return undefined;

  let message: unknown;
  try {
    const text = typeof frame === 'string' ? frame : decoder.decode(frame);
    message = JSON.parse(text, (_key, value: unknown, context?: { source: string }) => (
      typeof value === 'number' && context ? new JsonNumber(context.source) : value
    ));
  } catch {
    return undefined;
  }

  if (!isRecord(message) || message.type !== 'orderbook' || !isMarket(message.code)) return undefined;
  const { code, level, timestamp, orderbook_units: units } = message;
  if (!(level instanceof JsonNumber) || !/^-?0(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(level.source)) return undefined;
  if (!(timestamp instanceof JsonNumber) || !/^\d+$/.test(timestamp.source) || !Array.isArray(units)) return undefined;
  const timestampMs = Number(timestamp.source);
  if (!Number.isSafeInteger(timestampMs)) return undefined;

  const asks = [];
  const bids = [];
  for (const unit of units) {
    if (!isRecord(unit)) return undefined;
    const { ask_price: askPrice, ask_size: askSize, bid_price: bidPrice, bid_size: bidSize } = unit;
    if (!(askPrice instanceof JsonNumber) || !(askSize instanceof JsonNumber)
      || !(bidPrice instanceof JsonNumber) || !(bidSize instanceof JsonNumber)) return undefined;
    asks.push({ price: askPrice.source, quantity: askSize.source });
    bids.push({ price: bidPrice.source, quantity: bidSize.source });
  }
  return { market: code, timestampMs, asks, bids };
}
