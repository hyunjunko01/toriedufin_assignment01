import { readOrderAmounts } from './fill-rules.ts';
import {
  OrderBookEvaluator, type ConfirmedFills, type MemberOrder, type OrderBookDecision, type OrderBookSnapshot,
} from './order-book.ts';

type Market = MemberOrder['market'];

export interface NewOrder extends MemberOrder {
  orderId: string;
}

export interface OrderState extends NewOrder {
  receiptSequence: number;
}

export interface OrderEvaluation extends OrderBookDecision {
  orderId: string;
  receiptSequence: number;
}

export interface SnapshotResult {
  accepted: boolean;
  evaluations: OrderEvaluation[];
}

export interface ConfirmationRequest {
  requestId: string;
  market: Market;
}

export interface ConfirmationResult extends ConfirmationRequest {
  confirmedAtMs: number;
  orders: OrderEvaluation[];
}

/** Processes order and book events synchronously in one in-memory instance. */
export class OrderProcessor {
  readonly #book: OrderBookEvaluator;
  readonly #orders = new Map<string, OrderState>();
  readonly #confirmations = new Map<string, ConfirmationResult>();

  constructor(maxQuoteAgeMs?: number) {
    this.#book = new OrderBookEvaluator(maxQuoteAgeMs);
  }

  submitOrder(order: NewOrder, evaluatedAtMs: number): OrderEvaluation {
    if (!order.orderId || !order.memberId) throw new RangeError('Order and member IDs are required');
    if (this.#orders.has(order.orderId)) throw new RangeError('Order ID already exists');
    if (order.side !== 'BUY' && order.side !== 'SELL') throw new RangeError('Invalid order side');

    const { remaining } = readOrderAmounts(order);
    if (remaining.eq('0')) throw new RangeError('New order quantity must be positive');
    const state = {
      ...order, remainingQuantity: remaining.toFixed(), receiptSequence: this.#orders.size + 1,
    };
    const pending = this.#pendingOrders(order.market);
    pending.push(state);
    const evaluations = this.#evaluateOrders(pending, evaluatedAtMs);
    this.#orders.set(state.orderId, state);
    return evaluations[evaluations.length - 1];
  }

  observeSnapshot(snapshot: OrderBookSnapshot, receivedAtMs: number): SnapshotResult {
    const accepted = this.#book.observeSnapshot(snapshot, receivedAtMs);
    const evaluations = accepted ? this.#evaluateOrders(this.#pendingOrders(snapshot.market), receivedAtMs) : [];
    return { accepted, evaluations };
  }

  suspendQuotes(): void {
    this.#book.suspendQuotes();
  }

  /** A request confirms the current eligible orders in one market, in receipt order. */
  confirm({ requestId, market }: ConfirmationRequest, confirmedAtMs: number): ConfirmationResult {
    if (!requestId) throw new RangeError('Confirmation request ID is required');
    const previous = this.#confirmations.get(requestId);
    if (previous) {
      if (previous.market !== market) throw new RangeError('Confirmation request ID belongs to another market');
      return structuredClone(previous);
    }

    const pending = this.#pendingOrders(market);
    const orders = this.#evaluateOrders(pending, confirmedAtMs);
    const result = { requestId, market, confirmedAtMs, orders };
    const batch: ConfirmedFills[] = [];
    const updatedOrders: OrderState[] = [];
    for (const [index, order] of pending.entries()) {
      const decision = orders[index];
      if (decision.fills.length === 0) continue;
      batch.push({ scope: order, fills: decision.fills });
      updatedOrders.push({ ...order, remainingQuantity: decision.pendingQuantity });
    }

    if (batch.length === 0) return result;

    const recorded = structuredClone(result);
    // The book validates all deductions before the synchronous updates to limits, orders and history.
    this.#book.applyConfirmedFillBatch(batch);
    for (const order of updatedOrders) this.#orders.set(order.orderId, order);
    this.#confirmations.set(requestId, recorded);
    return result;
  }

  getOrder(orderId: string): OrderState | undefined {
    const order = this.#orders.get(orderId);
    return order && { ...order };
  }

  /** Returns committed confirmations, with price-level fills grouped by order. */
  listConfirmations(): ConfirmationResult[] {
    return structuredClone([...this.#confirmations.values()]);
  }

  #pendingOrders(market: Market): OrderState[] {
    // Map iteration preserves insertion order, including after an existing order is updated.
    return [...this.#orders.values()].filter((order) => order.market === market && order.remainingQuantity !== '0');
  }

  #evaluateOrders(orders: readonly OrderState[], evaluatedAtMs: number): OrderEvaluation[] {
    return this.#book.evaluateBatch(orders, evaluatedAtMs).map((decision, index) => ({
      orderId: orders[index].orderId,
      receiptSequence: orders[index].receiptSequence,
      ...decision,
    }));
  }
}
