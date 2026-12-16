import { readQuoteAmounts } from '../src/fill-rules.ts';
import { OrderProcessor } from '../src/order-processor.ts';
import { UpbitOrderBookFeed } from '../src/upbit-order-book-feed.ts';
import { UPBIT_MARKETS } from '../src/upbit-order-book-message.ts';

const processor = new OrderProcessor();
const remaining = new Set(UPBIT_MARKETS);

await new Promise<void>((resolve, reject) => {
  const finish = (error?: unknown) => {
    clearTimeout(timeout);
    feed.stop();
    if (error) reject(error);
    else resolve();
  };
  const feed = new UpbitOrderBookFeed(processor, {
    onSnapshot(snapshot, _evaluations, receivedAtMs) {
      if (!remaining.has(snapshot.market)) return;
      const [first, second] = snapshot.asks;
      if (!first || !second) return;

      try {
        const quantity = readQuoteAmounts(first).quantity.plus(readQuoteAmounts(second).quantity);
        const decision = processor.submitOrder({
          orderId: `check-${snapshot.market}`,
          memberId: 'live-check',
          market: snapshot.market,
          side: 'BUY',
          limitPrice: second.price,
          remainingQuantity: quantity.toFixed(),
        }, receivedAtMs);
        if (!decision.fills.length) throw new Error(`No eligible mock fill for ${snapshot.market}`);

        console.log(JSON.stringify({
          market: snapshot.market, quoteAgeMs: receivedAtMs - snapshot.timestampMs,
          fills: decision.fills, pendingQuantity: decision.pendingQuantity,
        }));
        remaining.delete(snapshot.market);
        if (!remaining.size) finish();
      } catch (error) {
        finish(error);
      }
    },
  });
  const timeout = setTimeout(() => finish(new Error(`No valid quote for ${[...remaining].join(', ')}`)), 15_000);
  feed.start();
});
