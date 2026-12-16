import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrderBookEvaluator, type ConfirmedFills, type OrderBookSnapshot } from '../src/order-book.ts';
import { OrderProcessor, type ConfirmationRequest, type NewOrder } from '../src/order-processor.ts';

const first: NewOrder = {
  orderId: 'first', memberId: 'A', market: 'KRW-ETH', side: 'BUY', limitPrice: '101', remainingQuantity: '0.8',
};
const second: NewOrder = { ...first, orderId: 'second' };
const request: ConfirmationRequest = { requestId: 'eth-1', market: 'KRW-ETH' };
const level = (price: string, quantity: string) => ({ price, quantity });

function snapshot(timestampMs: number, asks: OrderBookSnapshot['asks']): OrderBookSnapshot {
  return { market: 'KRW-ETH', timestampMs, asks, bids: [] };
}

test('a fixed quote reevaluates queued orders and confirms their shared limit in receipt order', () => {
  const processor = new OrderProcessor();
  assert.equal(processor.submitOrder(first, 9_900).reason, 'no_quote');
  assert.equal(processor.submitOrder(second, 9_900).reason, 'no_quote');

  const expected = [
    { orderId: 'first', receiptSequence: 1, fills: [level('100', '0.8')], pendingQuantity: '0' },
    { orderId: 'second', receiptSequence: 2, fills: [level('100', '0.2')], pendingQuantity: '0.6' },
  ];
  assert.deepEqual(processor.observeSnapshot(snapshot(10_000, [level('100', '1')]), 10_000), {
    accepted: true, evaluations: expected,
  });
  assert.deepEqual(processor.getOrder(first.orderId), { ...first, receiptSequence: 1 });

  const confirmation = processor.confirm(request, 10_000);
  assert.deepEqual(confirmation.orders, expected);
  assert.deepEqual(processor.getOrder(first.orderId), { ...first, remainingQuantity: '0', receiptSequence: 1 });
  assert.deepEqual(processor.getOrder(second.orderId), { ...second, remainingQuantity: '0.6', receiptSequence: 2 });
  assert.deepEqual(processor.listConfirmations(), [confirmation]);
  assert.equal(processor.confirm({ ...request, requestId: 'eth-2' }, 10_000).orders[0].reason, 'member_limit_exhausted');
});

test('a partial order keeps its price and queue position across fresh quotes and newer orders', () => {
  const processor = new OrderProcessor();
  const oldest = { ...first, limitPrice: '100', remainingQuantity: '2' };
  processor.observeSnapshot(snapshot(10_000, [level('100', '1')]), 10_000);
  assert.deepEqual(processor.submitOrder(oldest, 10_000).fills, [level('100', '1')]);
  processor.confirm(request, 10_000);

  const newer = processor.submitOrder(second, 10_001);
  assert.deepEqual(newer.fills, []);
  assert.equal(newer.reason, 'member_limit_exhausted');

  const otherMarketOrder = { ...first, orderId: 'btc-1', market: 'KRW-BTC' } as const;
  processor.submitOrder(otherMarketOrder, 10_002);
  const update = processor.observeSnapshot(snapshot(10_100, [level('100', '1.5'), level('101', '1')]), 10_100);
  const expected = [
    { orderId: 'first', receiptSequence: 1, fills: [level('100', '0.5')], pendingQuantity: '0.5' },
    { orderId: 'second', receiptSequence: 2, fills: [level('101', '0.8')], pendingQuantity: '0' },
  ];
  assert.deepEqual(update, { accepted: true, evaluations: expected });
  const confirmation = processor.confirm({ ...request, requestId: 'eth-2' }, 10_100);
  assert.deepEqual(confirmation.orders, expected);
  assert.deepEqual(processor.getOrder(oldest.orderId), { ...oldest, remainingQuantity: '0.5', receiptSequence: 1 });
  assert.deepEqual(processor.getOrder(otherMarketOrder.orderId), { ...otherMarketOrder, receiptSequence: 3 });

  const finalUpdate = processor.observeSnapshot(snapshot(10_200, [level('100', '2'), level('101', '1')]), 10_200);
  assert.deepEqual(finalUpdate.evaluations, [
    { orderId: 'first', receiptSequence: 1, fills: [level('100', '0.5')], pendingQuantity: '0' },
  ]);
});

test('a new order sharing a price takes only the quantity available after older waiting orders', () => {
  const processor = new OrderProcessor();
  processor.submitOrder(first, 9_900);
  processor.observeSnapshot(snapshot(10_000, [level('100', '1')]), 10_000);
  assert.deepEqual(processor.submitOrder(second, 10_001), {
    orderId: 'second', receiptSequence: 2, fills: [level('100', '0.2')], pendingQuantity: '0.6',
  });

  const otherMember = { ...second, orderId: 'third', memberId: 'B' };
  assert.deepEqual(processor.submitOrder(otherMember, 10_002).fills, [level('100', '0.8')]);
  assert.deepEqual(processor.confirm(request, 10_003).orders.map(({ fills }) => fills), [
    [level('100', '0.8')], [level('100', '0.2')], [level('100', '0.8')],
  ]);
});

test('a quote that expires between evaluation and confirmation leaves the request retryable', () => {
  const processor = new OrderProcessor();
  processor.observeSnapshot(snapshot(10_000, [level('100', '1')]), 10_000);
  assert.deepEqual(processor.submitOrder(first, 12_000).fills, [level('100', '0.8')]);
  assert.deepEqual(processor.confirm(request, 12_001).orders, [
    { orderId: 'first', receiptSequence: 1, fills: [], pendingQuantity: '0.8', reason: 'quote_outside_validity_window' },
  ]);
  assert.equal(processor.getOrder(first.orderId)?.remainingQuantity, '0.8');
  assert.deepEqual(processor.listConfirmations(), []);

  processor.observeSnapshot(snapshot(12_002, [level('101', '0.6')]), 12_002);
  const atBoundary = processor.confirm(request, 14_002);
  assert.deepEqual(atBoundary.orders, [
    { orderId: 'first', receiptSequence: 1, fills: [level('101', '0.6')], pendingQuantity: '0.2' },
  ]);
  assert.deepEqual(processor.listConfirmations(), [atBoundary]);
});

test('confirmation uses a changed quote and current order balance instead of a previous proposal', () => {
  const processor = new OrderProcessor();
  processor.observeSnapshot(snapshot(10_000, [level('100', '0.4'), level('101', '1')]), 10_000);
  assert.deepEqual(processor.submitOrder(first, 10_000).fills, [level('100', '0.4'), level('101', '0.4')]);
  processor.observeSnapshot(snapshot(10_100, [level('100', '0.2'), level('101', '0.1')]), 10_100);

  assert.deepEqual(processor.confirm(request, 10_100).orders, [
    { orderId: 'first', receiptSequence: 1, fills: [level('100', '0.2'), level('101', '0.1')], pendingQuantity: '0.5' },
  ]);
  processor.observeSnapshot(snapshot(10_200, [level('99', '2')]), 10_200);
  assert.deepEqual(processor.confirm({ ...request, requestId: 'eth-2' }, 10_200).orders, [
    { orderId: 'first', receiptSequence: 1, fills: [level('99', '0.5')], pendingQuantity: '0' },
  ]);
});

test('repeating a committed request returns its original result without spending newly available limits', () => {
  const processor = new OrderProcessor();
  processor.observeSnapshot(snapshot(10_000, [level('100', '0.5')]), 10_000);
  processor.submitOrder(first, 10_000);
  const confirmed = processor.confirm(request, 10_000);
  const original = structuredClone(confirmed);
  confirmed.orders[0].fills[0].quantity = '99';

  processor.observeSnapshot(snapshot(10_100, [level('100', '1')]), 10_100);
  assert.deepEqual(processor.confirm(request, 10_100), original);
  assert.equal(processor.getOrder(first.orderId)?.remainingQuantity, '0.3');
  assert.deepEqual(processor.listConfirmations(), [original]);
  assert.throws(() => processor.confirm({ ...request, market: 'KRW-BTC' }, 10_100), /another market/);

  const next = processor.confirm({ ...request, requestId: 'eth-2' }, 10_100);
  assert.deepEqual(next.orders[0].fills, [level('100', '0.3')]);
  assert.equal(processor.getOrder(first.orderId)?.remainingQuantity, '0');
});

test('a failure in batch validation leaves every balance and record untouched before retry', (t) => {
  const processor = new OrderProcessor();
  processor.observeSnapshot(snapshot(10_000, [level('100', '0.4'), level('101', '0.6')]), 10_000);
  processor.submitOrder(first, 10_000);
  processor.submitOrder(second, 10_000);

  const apply = OrderBookEvaluator.prototype.applyConfirmedFillBatch;
  const mock = t.mock.method(OrderBookEvaluator.prototype, 'applyConfirmedFillBatch', function (
    this: OrderBookEvaluator, batch: readonly ConfirmedFills[],
  ) {
    apply.call(this, [...batch, { scope: second, fills: [level('101', '0.1')] }]);
  });
  assert.throws(() => processor.confirm(request, 10_000), /within the member limit/);
  assert.deepEqual(processor.getOrder(first.orderId), { ...first, receiptSequence: 1 });
  assert.deepEqual(processor.getOrder(second.orderId), { ...second, receiptSequence: 2 });
  assert.deepEqual(processor.listConfirmations(), []);
  mock.mock.restore();

  const latest = processor.observeSnapshot(snapshot(10_100, [level('100', '0.25'), level('101', '0.65')]), 10_100);
  const expected = [
    { orderId: 'first', receiptSequence: 1, fills: [level('100', '0.25'), level('101', '0.55')], pendingQuantity: '0' },
    { orderId: 'second', receiptSequence: 2, fills: [level('101', '0.1')], pendingQuantity: '0.7' },
  ];
  assert.deepEqual(latest.evaluations, expected);
  const confirmed = processor.confirm(request, 10_100);
  assert.deepEqual(confirmed.orders, expected);
  assert.deepEqual(processor.confirm(request, 10_100), confirmed);
  assert.deepEqual(processor.listConfirmations(), [confirmed]);
});
