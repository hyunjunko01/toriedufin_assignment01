import { randomUUID } from 'node:crypto';
import type { OrderBookSnapshot } from './order-book.ts';
import type { OrderEvaluation, OrderProcessor } from './order-processor.ts';
import { parseUpbitOrderBook, UPBIT_MARKETS } from './upbit-order-book-message.ts';

const ENDPOINT = 'wss://api.upbit.com/websocket/v1';
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;

type FeedSocket = EventTarget & Pick<WebSocket, 'binaryType' | 'send' | 'close'>;

interface FeedOptions {
  createSocket?: (url: string) => FeedSocket;
  now?: () => number;
  onSnapshot?: (snapshot: OrderBookSnapshot, evaluations: OrderEvaluation[], receivedAtMs: number) => void;
}

export class UpbitOrderBookFeed {
  readonly #processor: OrderProcessor;
  readonly #createSocket: NonNullable<FeedOptions['createSocket']>;
  readonly #now: () => number;
  readonly #onSnapshot: FeedOptions['onSnapshot'];
  #running = false;
  #socket?: FeedSocket;
  #snapshotTimer?: ReturnType<typeof setTimeout>;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;

  constructor(processor: OrderProcessor, options: FeedOptions = {}) {
    this.#processor = processor;
    this.#createSocket = options.createSocket ?? ((url) => new WebSocket(url));
    this.#now = options.now ?? Date.now;
    this.#onSnapshot = options.onSnapshot;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    this.#processor.suspendQuotes();
    this.#connect();
  }

  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    clearTimeout(this.#reconnectTimer);
    this.#closeConnection();
  }

  #connect(): void {
    let socket: FeedSocket;
    try {
      socket = this.#createSocket(ENDPOINT);
    } catch {
      this.#scheduleReconnect();
      return;
    }
    this.#socket = socket;
    socket.binaryType = 'arraybuffer';

    socket.addEventListener('open', () => {
      if (socket !== this.#socket) return;
      try {
        socket.send(JSON.stringify([
          { ticket: randomUUID() },
          { type: 'orderbook', codes: UPBIT_MARKETS, level: 0 },
          { format: 'DEFAULT' },
        ]));
      } catch {
        this.#disconnect(socket);
      }
    }, { once: true });
    socket.addEventListener('message', (event) => {
      if (socket !== this.#socket || !(event instanceof MessageEvent)) return;
      const receivedAtMs = this.#now();
      const snapshot = parseUpbitOrderBook(event.data);
      if (!snapshot) return;

      const { accepted, evaluations } = this.#processor.observeSnapshot(snapshot, receivedAtMs);
      if (!accepted) return;
      this.#reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
      this.#watchSnapshots(socket);
      this.#onSnapshot?.(snapshot, evaluations, receivedAtMs);
    });
    socket.addEventListener('close', () => this.#disconnect(socket));
    socket.addEventListener('error', () => this.#disconnect(socket));
    this.#watchSnapshots(socket);
  }

  #watchSnapshots(socket: FeedSocket): void {
    clearTimeout(this.#snapshotTimer);
    this.#snapshotTimer = setTimeout(() => this.#disconnect(socket), SNAPSHOT_TIMEOUT_MS);
  }

  #disconnect(socket: FeedSocket): void {
    if (socket !== this.#socket) return;
    this.#closeConnection();
    this.#scheduleReconnect();
  }

  #closeConnection(): void {
    clearTimeout(this.#snapshotTimer);
    const socket = this.#socket;
    this.#socket = undefined;
    this.#processor.suspendQuotes();
    socket?.close();
  }

  #scheduleReconnect(): void {
    if (!this.#running) return;
    this.#reconnectTimer = setTimeout(() => this.#connect(), this.#reconnectDelayMs);
    this.#reconnectDelayMs = Math.min(this.#reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  }
}
