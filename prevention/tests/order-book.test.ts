import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrderBookEvaluator, type MemberOrder, type OrderBookSnapshot } from '../src/order-book.ts';

const buy: MemberOrder = {
  memberId: 'A', market: 'KRW-ETH', side: 'BUY', limitPrice: '101', remainingQuantity: '2',
};
const sell: MemberOrder = { ...buy, side: 'SELL', limitPrice: '100', remainingQuantity: '1.25' };
const level = (price: string, quantity: string) => ({ price, quantity });

function snapshot(
  timestampMs: number,
  asks: OrderBookSnapshot['asks'],
  bids: OrderBookSnapshot['bids'] = [],
): OrderBookSnapshot {
  return { market: 'KRW-ETH', timestampMs, asks, bids };
}

test('allocates buy orders from the lowest ask through the exact limit', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [level('102', '4'), level('101', '1'), level('100', '0.5')]), 10_000);

  const partial = { fills: [level('100', '0.5'), level('101', '1')], pendingQuantity: '0.5' };
  assert.deepEqual(evaluator.evaluate(buy, 10_000), partial);
  assert.deepEqual(evaluator.evaluate(buy, 10_000), partial);
  assert.deepEqual(evaluator.evaluate({ ...buy, remainingQuantity: '0.75' }, 10_000), {
    fills: [level('100', '0.5'), level('101', '0.25')], pendingQuantity: '0',
  });
});

test('allocates sell orders from the highest bid through the exact limit', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [], [level('100', '1'), level('99', '4'), level('105', '0.5')]), 10_000);

  assert.deepEqual(evaluator.evaluate(sell, 10_000), {
    fills: [level('105', '0.5'), level('100', '0.75')], pendingQuantity: '0',
  });
  assert.deepEqual(evaluator.evaluate({ ...sell, limitPrice: '106' }, 10_000), {
    fills: [], pendingQuantity: '1.25', reason: 'limit_price_not_met',
  });
});

test('scopes confirmed quantities to the member, market, order side and normalized price', () => {
  const evaluator = new OrderBookEvaluator();
  const eth = snapshot(10_000, [level('100', '1'), level('101', '1')], [level('100', '1')]);
  evaluator.observeSnapshot(eth, 10_000);
  evaluator.observeSnapshot({ ...eth, market: 'KRW-BTC' }, 10_000);
  evaluator.applyConfirmedFills(buy, [level('100.00', '0.75')]);
  evaluator.observeSnapshot(snapshot(10_100, [level('100.0', '1.0'), level('101', '1')], eth.bids), 10_100);

  assert.deepEqual(evaluator.evaluate(buy, 10_100), {
    fills: [level('100', '0.25'), level('101', '1')], pendingQuantity: '0.75',
  });
  const full = { fills: [level('100', '1'), level('101', '1')], pendingQuantity: '0' };
  assert.deepEqual(evaluator.evaluate({ ...buy, memberId: 'B' }, 10_100), full);
  assert.deepEqual(evaluator.evaluate({ ...buy, market: 'KRW-BTC' }, 10_100), full);
  assert.deepEqual(evaluator.evaluate(sell, 10_100), {
    fills: [level('100', '1')], pendingQuantity: '0.25',
  });
});

test('caps a decreasing level and restores only the observed increase', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [level('100', '2')]), 10_000);
  evaluator.applyConfirmedFills(buy, [level('100', '1')]);

  evaluator.observeSnapshot(snapshot(10_100, [level('100', '0.5')]), 10_100);
  assert.deepEqual(evaluator.evaluate(buy, 10_100), {
    fills: [level('100', '0.5')], pendingQuantity: '1.5',
  });
  evaluator.applyConfirmedFills(buy, [level('100', '0.5')]);

  evaluator.observeSnapshot(snapshot(10_200, [level('100', '0.5')]), 10_200);
  assert.deepEqual(evaluator.evaluate(buy, 10_200), {
    fills: [], pendingQuantity: '2', reason: 'member_limit_exhausted',
  });

  evaluator.observeSnapshot(snapshot(10_300, [level('100', '2')]), 10_300);
  assert.deepEqual(evaluator.evaluate(buy, 10_300), {
    fills: [level('100', '1.5')], pendingQuantity: '0.5',
  });
  assert.deepEqual(evaluator.evaluate({ ...buy, memberId: 'B' }, 10_300), {
    fills: [level('100', '2')], pendingQuantity: '0',
  });
});

test('a smaller quote preserves a lower member limit and a later equal quote refreshes only age', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [level('100', '2')]), 10_000);
  evaluator.applyConfirmedFills(buy, [level('100', '1.75')]);

  evaluator.observeSnapshot(snapshot(10_100, [level('100', '1')]), 10_100);
  const limited = { fills: [level('100', '0.25')], pendingQuantity: '1.75' };
  assert.deepEqual(evaluator.evaluate(buy, 10_100), limited);

  evaluator.observeSnapshot(snapshot(12_001, [level('100', '1')]), 12_001);
  assert.deepEqual(evaluator.evaluate(buy, 12_101), limited);
});

test('retains each member limit when its price leaves and reenters the snapshot', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [level('100', '1')]), 10_000);
  evaluator.applyConfirmedFills(buy, [level('100', '0.75')]);

  evaluator.observeSnapshot(snapshot(10_100, [level('101', '1')]), 10_100);
  assert.deepEqual(evaluator.evaluate(buy, 10_100), {
    fills: [level('101', '1')], pendingQuantity: '1',
  });

  evaluator.observeSnapshot(snapshot(10_200, [level('100', '1')]), 10_200);
  assert.deepEqual(evaluator.evaluate(buy, 10_200), {
    fills: [level('100', '0.25')], pendingQuantity: '1.75',
  });

  evaluator.observeSnapshot(snapshot(10_300, []), 10_300);
  assert.deepEqual(evaluator.evaluate(buy, 10_300), {
    fills: [], pendingQuantity: '2', reason: 'no_quote',
  });
  evaluator.observeSnapshot(snapshot(10_400, [level('100', '1.5')]), 10_400);
  assert.deepEqual(evaluator.evaluate(buy, 10_400), {
    fills: [level('100', '0.75')], pendingQuantity: '1.25',
  });
});

test('ignores stale, out-of-order and duplicate snapshots without refilling limits', () => {
  const evaluator = new OrderBookEvaluator();
  const initial = snapshot(10_000, [level('100', '1')]);
  assert.equal(evaluator.observeSnapshot(initial, 12_000), true);
  evaluator.applyConfirmedFills(buy, [level('100', '0.75')]);
  assert.equal(evaluator.observeSnapshot(snapshot(9_999, [level('100', '3')]), 10_000), false);
  assert.equal(evaluator.observeSnapshot(snapshot(10_000, [level('100.0', '1.00')]), 12_000), false);
  assert.equal(evaluator.observeSnapshot(snapshot(10_001, [level('100', '3')]), 12_002), false);
  assert.deepEqual(evaluator.evaluate(buy, 12_000), {
    fills: [level('100', '0.25')], pendingQuantity: '1.75',
  });
  assert.deepEqual(evaluator.evaluate(buy, 12_001), {
    fills: [], pendingQuantity: '2', reason: 'quote_outside_validity_window',
  });
});

test('waits for a newer snapshot after conflicting data has the same timestamp', () => {
  const evaluator = new OrderBookEvaluator();
  const initial = snapshot(10_000, [level('100', '1')]);
  evaluator.observeSnapshot(initial, 10_000);
  evaluator.applyConfirmedFills(buy, [level('100', '1')]);
  assert.equal(evaluator.observeSnapshot(snapshot(10_000, [level('100', '2')]), 10_000), false);
  assert.equal(evaluator.observeSnapshot(initial, 10_000), false);
  assert.deepEqual(evaluator.evaluate(buy, 10_000), {
    fills: [], pendingQuantity: '2', reason: 'quote_timestamp_conflict',
  });

  evaluator.observeSnapshot(snapshot(10_100, [level('100', '1.5')]), 10_100);
  assert.deepEqual(evaluator.evaluate(buy, 10_100), {
    fills: [level('100', '0.5')], pendingQuantity: '1.5',
  });
});

test('applies a confirmed batch only if all of its quantities fit', () => {
  const evaluator = new OrderBookEvaluator();
  evaluator.observeSnapshot(snapshot(10_000, [level('100', '1'), level('101', '1')]), 10_000);
  const before = evaluator.evaluate(buy, 10_000);
  assert.throws(() => evaluator.applyConfirmedFills(buy, [level('100', '0.5'), level('101', '1.5')]), RangeError);
  assert.throws(() => evaluator.applyConfirmedFills(buy, [level('100', '0.6'), level('100.0', '0.5')]), RangeError);
  assert.deepEqual(evaluator.evaluate(buy, 10_000), before);

  evaluator.applyConfirmedFills(buy, [level('100', '0.5'), level('101', '0.25')]);
  assert.deepEqual(evaluator.evaluate(buy, 10_000), {
    fills: [level('100', '0.5'), level('101', '0.75')], pendingQuantity: '0.75',
  });
});

test('keeps exact quantities across prices and skips a snapshot with duplicate prices', () => {
  const evaluator = new OrderBookEvaluator(500);
  const fine = '0.00000000000000000000000001';
  const order = { ...buy, remainingQuantity: '1.00000000000000000000000002' };
  evaluator.observeSnapshot(snapshot(10_000, [level('100', '1'), level('101', fine)]), 10_000);
  assert.equal(evaluator.observeSnapshot(snapshot(10_100, [level('100', '3'), level('100.0', '2')]), 10_100), false);
  assert.deepEqual(evaluator.evaluate(order, 10_500), {
    fills: [level('100', '1'), level('101', fine)], pendingQuantity: fine,
  });
  assert.deepEqual(evaluator.evaluate(order, 10_501), {
    fills: [], pendingQuantity: order.remainingQuantity, reason: 'quote_outside_validity_window',
  });
});
