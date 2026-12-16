import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrderProcessor, type ConfirmationRequest, type NewOrder } from '../src/order-processor.ts';
import { UpbitOrderBookFeed } from '../src/upbit-order-book-feed.ts';
import { parseUpbitOrderBook } from '../src/upbit-order-book-message.ts';

function frame(market: string, timestampMs: number, askSize = '1'): string {
  return `{"type":"orderbook","code":"${market}","timestamp":${timestampMs},"level":0,
    "orderbook_units":[{"ask_price":100.0,"ask_size":${askSize},"bid_price":99,"bid_size":3e-8}]}`;
}

class FakeSocket extends EventTarget {
  binaryType: WebSocket['binaryType'] = 'blob';
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.dispatchEvent(new Event('close'));
  }

  message(data: string): void {
    const binary = new TextEncoder().encode(data).buffer;
    this.dispatchEvent(new MessageEvent('message', { data: binary }));
  }
}

const order: NewOrder = {
  orderId: 'eth', memberId: 'A', market: 'KRW-ETH', side: 'BUY', limitPrice: '100', remainingQuantity: '2',
};

function confirm(processor: OrderProcessor, requestId: string, atMs: number, market: ConfirmationRequest['market'] = 'KRW-ETH') {
  return processor.confirm({ requestId, market }, atMs).orders[0];
}

test('decodes numeric tokens exactly from DEFAULT frames in text or binary', () => {
  const precise = '0.12345678901234567890123456789';
  const message = frame('KRW-ETH', 1_797_420_000_000, precise).replace('"ask_price":100.0', '"ask_price":9007199254740993');
  const expected = {
    market: 'KRW-ETH', timestampMs: 1_797_420_000_000,
    asks: [{ price: '9007199254740993', quantity: precise }], bids: [{ price: '99', quantity: '3e-8' }],
  };
  assert.deepEqual(parseUpbitOrderBook(message), expected);
  assert.deepEqual(parseUpbitOrderBook(new TextEncoder().encode(message).buffer), expected);
});

test('ignores control frames, malformed levels, unsupported markets and non-default grouping', () => {
  const valid = frame('KRW-BTC', 10_000);
  for (const invalid of [
    '{', '{"status":"UP"}', '{"error":{"name":"INVALID_PARAM"}}',
    frame('KRW-XRP', 10_000), frame('KRW-BTC', 10_000, '"1"'),
    valid.replace('"level":0', '"level":1000'), valid.replace('10000', '10000.0000000000000001'),
    valid.replace('10000', '9007199254740993'), valid.replace('"bid_size":3e-8', '"bid_size":null'),
    Uint8Array.of(255).buffer,
  ]) {
    assert.equal(parseUpbitOrderBook(invalid), undefined);
  }
});

test('reconnects and resumes each market only on newer valid data while preserving spent limits', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const processor = new OrderProcessor();
  const sockets: FakeSocket[] = [];
  const observed: string[] = [];
  let now = 10_000;
  const feed = new UpbitOrderBookFeed(processor, {
    createSocket(url) {
      assert.equal(url, 'wss://api.upbit.com/websocket/v1');
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    now: () => now,
    onSnapshot(snapshot) { observed.push(snapshot.market); },
  });
  t.after(() => feed.stop());

  feed.start();
  feed.start();
  assert.equal(sockets.length, 1);
  const first = sockets[0];
  first.dispatchEvent(new Event('open'));
  assert.equal(first.binaryType, 'arraybuffer');
  assert.equal(first.sent.length, 1);
  const [ticket, subscription, format] = JSON.parse(first.sent[0]);
  assert.ok(ticket.ticket);
  assert.deepEqual(subscription, { type: 'orderbook', codes: ['KRW-BTC', 'KRW-ETH'], level: 0 });
  assert.deepEqual(format, { format: 'DEFAULT' });

  processor.submitOrder(order, now);
  processor.submitOrder({ ...order, orderId: 'btc', market: 'KRW-BTC' }, now);
  first.message(frame('KRW-ETH', now));
  first.message(frame('KRW-BTC', now));
  assert.deepEqual(confirm(processor, 'before-break', now).fills, [{ price: '100', quantity: '1' }]);

  first.dispatchEvent(new Event('close'));
  assert.equal(confirm(processor, 'disconnected-eth', now).reason, 'quote_unavailable');
  assert.equal(confirm(processor, 'disconnected-btc', now, 'KRW-BTC').reason, 'quote_unavailable');

  t.mock.timers.tick(1_000);
  now = 11_000;
  assert.equal(sockets.length, 2);
  const second = sockets[1];
  second.dispatchEvent(new Event('open'));
  const [newTicket, newSubscription, newFormat] = JSON.parse(second.sent[0]);
  assert.notEqual(newTicket.ticket, ticket.ticket);
  assert.deepEqual(newSubscription, subscription);
  assert.deepEqual(newFormat, format);

  first.message(frame('KRW-ETH', now, '3'));
  first.dispatchEvent(new Event('close'));
  first.dispatchEvent(new Event('error'));
  second.message(frame('KRW-ETH', 9_999, '3'));
  second.message(frame('KRW-ETH', 10_000));
  assert.deepEqual(observed, ['KRW-ETH', 'KRW-BTC']);
  assert.equal(confirm(processor, 'duplicate-after-reconnect', now).reason, 'quote_unavailable');

  now = 12_100;
  second.message(frame('KRW-ETH', 10_099, '3'));
  assert.equal(confirm(processor, 'delayed-after-reconnect', now).reason, 'quote_unavailable');
  second.message(frame('KRW-ETH', now));
  assert.equal(confirm(processor, 'fresh-unchanged-eth', now).reason, 'member_limit_exhausted');
  assert.equal(confirm(processor, 'still-waiting-for-btc', now, 'KRW-BTC').reason, 'quote_unavailable');

  now += 1;
  second.message(frame('KRW-ETH', now, '1.4'));
  second.message(frame('KRW-BTC', now, '0.5'));
  assert.deepEqual(confirm(processor, 'fresh-increase-eth', now).fills, [{ price: '100', quantity: '0.4' }]);
  assert.deepEqual(confirm(processor, 'fresh-btc', now, 'KRW-BTC').fills, [{ price: '100', quantity: '0.5' }]);
  assert.deepEqual(observed, ['KRW-ETH', 'KRW-BTC', 'KRW-ETH', 'KRW-ETH', 'KRW-BTC']);
});

test('same-timestamp conflicts from the feed block fills until a newer snapshot is accepted', (t) => {
  const processor = new OrderProcessor();
  const socket = new FakeSocket();
  let now = 10_000;
  const feed = new UpbitOrderBookFeed(processor, { createSocket: () => socket, now: () => now });
  t.after(() => feed.stop());
  feed.start();
  socket.dispatchEvent(new Event('open'));

  processor.submitOrder(order, now);
  socket.message(frame('KRW-ETH', now));
  assert.deepEqual(confirm(processor, 'initial', now).fills, [{ price: '100', quantity: '1' }]);
  socket.message(frame('KRW-ETH', now, '3'));
  socket.message(frame('KRW-ETH', now));
  assert.equal(confirm(processor, 'conflict', now).reason, 'quote_timestamp_conflict');

  now += 1;
  socket.message(frame('KRW-ETH', now, '1.2'));
  assert.deepEqual(confirm(processor, 'newer', now).fills, [{ price: '100', quantity: '0.2' }]);
});

test('a silent socket times out, retries back off, and stop cancels reconnection', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const processor = new OrderProcessor();
  const sockets: FakeSocket[] = [];
  const feed = new UpbitOrderBookFeed(processor, {
    createSocket() {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    now: () => 10_000,
  });
  t.after(() => feed.stop());
  feed.start();
  sockets[0].dispatchEvent(new Event('open'));

  t.mock.timers.tick(10_000);
  assert.equal(sockets[0].closed, true);
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2);
  sockets[1].dispatchEvent(new Event('error'));
  t.mock.timers.tick(1_999);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 3);
  sockets[2].dispatchEvent(new Event('error'));

  feed.stop();
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 3);
});
