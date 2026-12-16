import type Big from 'big.js';
import type { Fill, LimitOrder, QuoteLevel } from './evaluate-fill.ts';
import {
  DEFAULT_MAX_QUOTE_AGE_MS, isQuoteFresh, matchesLimit, minQuantity,
  readOrderAmounts, readQuoteAmounts, validateMaxQuoteAge,
} from './fill-rules.ts';

type OrderBookLevel = Pick<QuoteLevel, 'price' | 'quantity'>;

export interface OrderBookSnapshot {
  market: LimitOrder['market'];
  timestampMs: number;
  bids: readonly OrderBookLevel[];
  asks: readonly OrderBookLevel[];
}

export interface MemberOrder extends LimitOrder {
  memberId: string;
}

type MemberScope = Pick<MemberOrder, 'memberId' | 'market' | 'side'>;

export interface ConfirmedFills {
  scope: MemberScope;
  fills: readonly Fill[];
}

type HoldReason = 'no_quote' | 'quote_unavailable' | 'quote_outside_validity_window' | 'quote_timestamp_conflict'
  | 'limit_price_not_met' | 'no_available_quantity' | 'member_limit_exhausted';

export interface OrderBookDecision {
  fills: Fill[];
  pendingQuantity: string;
  reason?: HoldReason;
}

type LevelAmounts = ReturnType<typeof readQuoteAmounts>;
type ParsedLevels = Map<string, LevelAmounts>;

interface TrackedLevel extends LevelAmounts {
  memberLimits: Map<string, Big>;
}

type StagedLimits = Map<TrackedLevel, Map<string, Big>>;

interface BookSide {
  visible: Map<string, TrackedLevel>;
  lastSeen: Map<string, TrackedLevel>;
}

interface MarketBook {
  timestampMs: number;
  available: boolean;
  conflicted: boolean;
  bids: BookSide;
  asks: BookSide;
}

function parseLevels(levels: readonly OrderBookLevel[], descending: boolean): ParsedLevels {
  const parsed = new Map<string, LevelAmounts>();
  for (const level of levels) {
    const amounts = readQuoteAmounts(level);
    const key = amounts.price.toFixed();
    if (parsed.has(key)) throw new RangeError(`Duplicate quote price: ${key}`);
    parsed.set(key, amounts);
  }
  return new Map([...parsed].sort(([, left], [, right]) => (
    descending ? right.price.cmp(left.price) : left.price.cmp(right.price)
  )));
}

function sameLevels(visible: BookSide['visible'], incoming: ParsedLevels): boolean {
  if (visible.size !== incoming.size) return false;
  for (const [price, level] of visible) {
    const updated = incoming.get(price);
    if (!updated || !level.quantity.eq(updated.quantity)) return false;
  }
  return true;
}

function observeSide(previous: BookSide | undefined, incoming: ParsedLevels): BookSide {
  const lastSeen = previous?.lastSeen ?? new Map<string, TrackedLevel>();
  const visible = new Map<string, TrackedLevel>();
  for (const [key, amounts] of incoming) {
    const earlier = lastSeen.get(key);
    const memberLimits = earlier?.memberLimits ?? new Map<string, Big>();
    if (earlier && !amounts.quantity.eq(earlier.quantity)) {
      const change = amounts.quantity.minus(earlier.quantity);
      for (const [memberId, limit] of memberLimits) {
        const updated = change.gt('0') ? limit.plus(change) : minQuantity(limit, amounts.quantity);
        memberLimits.set(memberId, updated);
      }
    }
    const level = { ...amounts, memberLimits };
    lastSeen.set(key, level);
    visible.set(key, level);
  }
  return { visible, lastSeen };
}

function oppositeLevels(book: MarketBook, side: LimitOrder['side']): BookSide['visible'] {
  return side === 'BUY' ? book.asks.visible : book.bids.visible;
}

function memberLimit(level: TrackedLevel, memberId: string, staged?: StagedLimits): Big {
  return staged?.get(level)?.get(memberId) ?? level.memberLimits.get(memberId) ?? level.quantity;
}

function stageLimit(staged: StagedLimits, level: TrackedLevel, memberId: string, limit: Big): void {
  let limits = staged.get(level);
  if (!limits) {
    limits = new Map();
    staged.set(level, limits);
  }
  limits.set(memberId, limit);
}

export class OrderBookEvaluator {
  readonly #books = new Map<LimitOrder['market'], MarketBook>();
  readonly #maxQuoteAgeMs: number;

  constructor(maxQuoteAgeMs = DEFAULT_MAX_QUOTE_AGE_MS) {
    validateMaxQuoteAge(maxQuoteAgeMs);
    this.#maxQuoteAgeMs = maxQuoteAgeMs;
  }

  /** Requires a newer snapshot for each market while retaining all observed amounts and limits. */
  suspendQuotes(): void {
    for (const book of this.#books.values()) book.available = false;
  }

  /** Returns true when a newer, valid snapshot becomes the current book. */
  observeSnapshot(snapshot: OrderBookSnapshot, receivedAtMs: number): boolean {
    if (!isQuoteFresh(snapshot.timestampMs, receivedAtMs, this.#maxQuoteAgeMs)) return false;
    const previous = this.#books.get(snapshot.market);
    if (previous && snapshot.timestampMs < previous.timestampMs) return false;

    let bids: ParsedLevels;
    let asks: ParsedLevels;
    try {
      bids = parseLevels(snapshot.bids, true);
      asks = parseLevels(snapshot.asks, false);
    } catch {
      return false;
    }

    if (previous && snapshot.timestampMs === previous.timestampMs) {
      if (!sameLevels(previous.bids.visible, bids) || !sameLevels(previous.asks.visible, asks)) {
        previous.conflicted = true;
      }
      return false;
    }

    this.#books.set(snapshot.market, {
      timestampMs: snapshot.timestampMs,
      available: true,
      conflicted: false,
      bids: observeSide(previous?.bids, bids),
      asks: observeSide(previous?.asks, asks),
    });
    return true;
  }

  /** Proposes fills against the current book and member limit without spending it. */
  evaluate(order: MemberOrder, evaluatedAtMs: number): OrderBookDecision {
    return this.#evaluate(order, evaluatedAtMs);
  }

  /** Proposes fills in input order, carrying each proposal's limit usage into the next. */
  evaluateBatch(orders: readonly MemberOrder[], evaluatedAtMs: number): OrderBookDecision[] {
    const staged: StagedLimits = new Map();
    return orders.map((order) => this.#evaluate(order, evaluatedAtMs, staged));
  }

  #evaluate(order: MemberOrder, evaluatedAtMs: number, staged?: StagedLimits): OrderBookDecision {
    const { remaining, limitPrice } = readOrderAmounts(order);
    const hold = (reason: HoldReason): OrderBookDecision => ({
      fills: [], pendingQuantity: remaining.toFixed(), reason,
    });
    const book = this.#books.get(order.market);
    if (!book) return hold('no_quote');
    if (!book.available) return hold('quote_unavailable');
    if (!isQuoteFresh(book.timestampMs, evaluatedAtMs, this.#maxQuoteAgeMs)) {
      return hold('quote_outside_validity_window');
    }
    if (book.conflicted) return hold('quote_timestamp_conflict');

    const levels = oppositeLevels(book, order.side);
    if (levels.size === 0) return hold('no_quote');
    if (remaining.eq('0')) return hold('no_available_quantity');

    const fills: Fill[] = [];
    let pending = remaining;
    let reason: HoldReason = 'limit_price_not_met';
    for (const level of levels.values()) {
      if (!matchesLimit(order.side, level.price, limitPrice)) break;
      if (level.quantity.eq('0')) {
        if (reason === 'limit_price_not_met') reason = 'no_available_quantity';
        continue;
      }
      const limit = memberLimit(level, order.memberId, staged);
      const quantity = minQuantity(pending, minQuantity(level.quantity, limit));
      if (quantity.eq('0')) {
        reason = 'member_limit_exhausted';
        continue;
      }
      fills.push({ price: level.price.toFixed(), quantity: quantity.toFixed() });
      if (staged) stageLimit(staged, level, order.memberId, limit.minus(quantity));
      pending = pending.minus(quantity);
      if (pending.eq('0')) break;
    }

    return fills.length === 0 ? hold(reason) : { fills, pendingQuantity: pending.toFixed() };
  }

  /** Records confirmed quantities in event order against their book, as a single batch. */
  applyConfirmedFills(scope: MemberScope, fills: readonly Fill[]): void {
    this.applyConfirmedFillBatch([{ scope, fills }]);
  }

  /** Validates all orders' fills before making any member-limit deductions. */
  applyConfirmedFillBatch(batch: readonly ConfirmedFills[]): void {
    const staged: StagedLimits = new Map();
    for (const { scope, fills } of batch) {
      const book = this.#books.get(scope.market);
      const levels = book?.available && !book.conflicted ? oppositeLevels(book, scope.side) : undefined;
      for (const fill of fills) {
        const { price, quantity } = readQuoteAmounts(fill);
        const level = levels?.get(price.toFixed());
        if (!level) throw new RangeError('Confirmed fill price is absent from the current book');
        const limit = memberLimit(level, scope.memberId, staged);
        if (quantity.eq('0') || quantity.gt(limit)) {
          throw new RangeError('Confirmed fill quantity must be positive and within the member limit');
        }
        stageLimit(staged, level, scope.memberId, limit.minus(quantity));
      }
    }

    for (const [level, limits] of staged) {
      for (const [memberId, limit] of limits) level.memberLimits.set(memberId, limit);
    }
  }
}
