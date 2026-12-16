import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateFill, type LimitOrder, type QuoteLevel } from '../src/evaluate-fill.ts';

const buy: LimitOrder = { market: 'KRW-ETH', side: 'BUY', limitPrice: '101', remainingQuantity: '2' };
const sell: LimitOrder = { ...buy, side: 'SELL', limitPrice: '100' };
const ask: QuoteLevel = { market: 'KRW-ETH', side: 'SELL', price: '100', quantity: '0.5', timestampMs: 10_000 };
const bid: QuoteLevel = { ...ask, side: 'BUY' };
const partial = { fill: { price: '100', quantity: '0.5' }, pendingQuantity: '1.5' };
const held = (reason: string) => ({ fill: null, pendingQuantity: '2', reason });

test('allocates partial quantities at the quote price', () => {
  assert.deepEqual(evaluateFill(buy, ask, 10_000), partial);
});

test('fills the entire order when the quote has more liquidity', () => {
  assert.deepEqual(evaluateFill(buy, { ...ask, quantity: '3' }, 10_000), {
    fill: { price: '100', quantity: '2' }, pendingQuantity: '0',
  });
});

for (const [order, quote, rejectedPrice] of [[{ ...buy, limitPrice: '100' }, ask, '100.01'], [sell, bid, '99.99']] as const) {
  test(`accepts the exact ${order.side} limit and holds a quote beyond it`, () => {
    assert.deepEqual(evaluateFill(order, { ...quote, price: '100.0' }, 10_000), partial);
    assert.deepEqual(evaluateFill(order, { ...quote, price: rejectedPrice }, 10_000), held('limit_price_not_met'));
  });
}

test('enforces the inclusive default and configurable quote age limits', () => {
  const invalidTime = held('quote_outside_validity_window');
  assert.deepEqual(evaluateFill(buy, ask, 12_000), partial);
  assert.deepEqual(evaluateFill(buy, ask, 12_001), invalidTime);
  assert.deepEqual(evaluateFill(buy, ask, 9_999), invalidTime);
  assert.deepEqual(evaluateFill(buy, ask, 12_001, 2_001), partial);
});

test('holds the entire order when usable liquidity is missing', () => {
  assert.deepEqual(evaluateFill(buy, null, 10_000), held('no_quote'));
  assert.deepEqual(evaluateFill(buy, bid, 10_000), held('quote_mismatch'));
  assert.deepEqual(evaluateFill(buy, { ...ask, market: 'KRW-BTC' }, 10_000), held('quote_mismatch'));
  assert.deepEqual(evaluateFill(buy, { ...ask, quantity: '0' }, 10_000), held('no_available_quantity'));
});

test('holds the entire order when a quote has malformed fields', () => {
  for (const fields of [{ price: 'abc' }, { price: '0' }, { quantity: '-0.5' }]) {
    assert.deepEqual(evaluateFill(buy, { ...ask, ...fields }, 10_000), held('invalid_quote'));
  }

  const unknownSide = { ...ask, side: 'UNKNOWN' } as unknown as QuoteLevel;
  assert.deepEqual(evaluateFill(buy, unknownSide, 10_000), held('quote_mismatch'));

  const stringTimestamp = { ...ask, timestampMs: '10000' } as unknown as QuoteLevel;
  assert.deepEqual(evaluateFill(buy, stringTimestamp, 10_000), held('quote_outside_validity_window'));
});

test('preserves decimals beyond JavaScript number precision', () => {
  const order = { ...buy, remainingQuantity: '1.00000000000000000000000001' };
  assert.deepEqual(evaluateFill(order, { ...ask, quantity: '1' }, 10_000), {
    fill: { price: '100', quantity: '1' }, pendingQuantity: '0.00000000000000000000000001',
  });
});
