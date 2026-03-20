import redis from '../config/redis';
import { io } from '../server';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Ticker {
  symbol: string;
  lastPrice: string;
  priceChange: string;
  priceChangePercent: string;
  highPrice: string;
  lowPrice: string;
  volume: string;       // base asset volume
  quoteVolume: string;  // quote asset volume
  openPrice: string;
  closePrice: string;
  ts: number;
}

export interface OrderBookLevel {
  price: string;
  qty: string;
}

export interface OrderBook {
  symbol: string;
  bids: OrderBookLevel[];  // sorted high→low
  asks: OrderBookLevel[];  // sorted low→high
  lastUpdateId: number;
  ts: number;
}

export interface Kline {
  openTime: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  closeTime: number;
  quoteVolume: string;
  trades: number;
}

// ─── Supported markets ────────────────────────────────────────────────────────

export const SUPPORTED_SYMBOLS = ['BTCUSDT', 'ETHUSDT', 'TRXUSDT', 'SOLUSDT', 'BNBUSDT'];
export const SUPPORTED_INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d'];

const INTERVAL_MS: Record<string, number> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

// ─── In-memory mark price cache (sync access for futures engine) ──────────────
const markPriceCache: Record<string, number> = {};

/** Returns last known mark price synchronously (0 if not yet received) */
export function getMarkPrice(symbol: string): number {
  return markPriceCache[symbol] ?? 0;
}

export function setMarkPrice(symbol: string, price: number) {
  markPriceCache[symbol] = price;
}

// ─── Redis key helpers ────────────────────────────────────────────────────────

const tickerKey   = (s: string) => `market:ticker:${s}`;
const klineKey    = (s: string, i: string) => `market:kline:${s}:${i}`;
const orderbookKey = (s: string) => `market:ob:${s}`;

// ─── Ticker ───────────────────────────────────────────────────────────────────

export async function getTicker(symbol: string): Promise<Ticker | null> {
  const raw = await redis.get(tickerKey(symbol));
  return raw ? JSON.parse(raw) : null;
}

export async function getAllTickers(): Promise<Ticker[]> {
  const keys = SUPPORTED_SYMBOLS.map(tickerKey);
  const raws = await redis.mget(...keys);
  return raws.filter(Boolean).map((r) => JSON.parse(r!));
}

export async function setTicker(ticker: Ticker) {
  await redis.set(tickerKey(ticker.symbol), JSON.stringify(ticker), 'EX', 30);
  setMarkPrice(ticker.symbol, parseFloat(ticker.lastPrice));
  io.to(`ticker:${ticker.symbol}`).emit('ticker', ticker);
  io.to('ticker:all').emit('ticker', ticker);
}

// ─── Order Book ───────────────────────────────────────────────────────────────

export async function getOrderBook(symbol: string, depth: number = 20): Promise<OrderBook | null> {
  const raw = await redis.get(orderbookKey(symbol));
  if (!raw) return null;
  const ob: OrderBook = JSON.parse(raw);
  return {
    ...ob,
    bids: ob.bids.slice(0, depth),
    asks: ob.asks.slice(0, depth),
  };
}

export async function updateOrderBook(symbol: string, bids: OrderBookLevel[], asks: OrderBookLevel[]) {
  const ob: OrderBook = {
    symbol,
    bids: bids.sort((a, b) => parseFloat(b.price) - parseFloat(a.price)),
    asks: asks.sort((a, b) => parseFloat(a.price) - parseFloat(b.price)),
    lastUpdateId: Date.now(),
    ts: Date.now(),
  };
  await redis.set(orderbookKey(symbol), JSON.stringify(ob), 'EX', 60);
  io.to(`ob:${symbol}`).emit('orderbook', {
    symbol,
    bids: ob.bids.slice(0, 20),
    asks: ob.asks.slice(0, 20),
    lastUpdateId: ob.lastUpdateId,
  });
}

// ─── Klines ───────────────────────────────────────────────────────────────────

export async function getKlines(symbol: string, interval: string, limit: number = 100): Promise<Kline[]> {
  const raw = await redis.lrange(klineKey(symbol, interval), -limit, -1);
  return raw.map((r) => JSON.parse(r));
}

export async function appendKline(symbol: string, interval: string, kline: Kline) {
  const key = klineKey(symbol, interval);
  await redis.rpush(key, JSON.stringify(kline));
  await redis.ltrim(key, -500, -1); // keep last 500 candles
  await redis.expire(key, 7 * 24 * 3600); // 7 day TTL
  io.to(`kline:${symbol}:${interval}`).emit('kline', { symbol, interval, kline });
}

// ─── Simulated price feed (for dev/testing without real exchange connection) ──

const BASE_PRICES: Record<string, number> = {
  BTCUSDT: 67000,
  ETHUSDT: 3500,
  TRXUSDT: 0.12,
  SOLUSDT: 180,
  BNBUSDT: 580,
};

const currentPrices: Record<string, number> = { ...BASE_PRICES };

function randomWalk(price: number, volatility: number = 0.002): number {
  const change = price * volatility * (Math.random() * 2 - 1);
  return Math.max(price + change, price * 0.5);
}

export function startSimulatedFeed() {
  console.log('📊 Simulated market feed started');

  // Tick every 2 seconds — update prices + emit tickers
  setInterval(async () => {
    for (const symbol of SUPPORTED_SYMBOLS) {
      const prev = currentPrices[symbol];
      const curr = randomWalk(prev);
      currentPrices[symbol] = curr;

      const change = curr - prev;
      const changePct = (change / prev) * 100;

      const ticker: Ticker = {
        symbol,
        lastPrice: curr.toFixed(6),
        priceChange: change.toFixed(6),
        priceChangePercent: changePct.toFixed(4),
        highPrice: (curr * 1.02).toFixed(6),
        lowPrice: (curr * 0.98).toFixed(6),
        volume: (Math.random() * 10000).toFixed(2),
        quoteVolume: (Math.random() * 10000 * curr).toFixed(2),
        openPrice: prev.toFixed(6),
        closePrice: curr.toFixed(6),
        ts: Date.now(),
      };

      await setTicker(ticker);
    }
  }, 2000);

  // Kline builder — every minute build a 1m candle
  setInterval(async () => {
    const now = Date.now();
    for (const symbol of SUPPORTED_SYMBOLS) {
      const price = currentPrices[symbol];
      for (const interval of SUPPORTED_INTERVALS) {
        const ms = INTERVAL_MS[interval];
        const openTime = Math.floor(now / ms) * ms;
        const kline: Kline = {
          openTime,
          open: (price * 0.999).toFixed(6),
          high: (price * 1.003).toFixed(6),
          low: (price * 0.997).toFixed(6),
          close: price.toFixed(6),
          volume: (Math.random() * 100).toFixed(4),
          closeTime: openTime + ms - 1,
          quoteVolume: (Math.random() * 100 * price).toFixed(2),
          trades: Math.floor(Math.random() * 500),
        };
        await appendKline(symbol, interval, kline);
      }
    }
  }, 60_000);

  // Orderbook simulation — every 3 seconds
  setInterval(async () => {
    for (const symbol of SUPPORTED_SYMBOLS) {
      const mid = currentPrices[symbol];
      const bids: OrderBookLevel[] = [];
      const asks: OrderBookLevel[] = [];

      for (let i = 1; i <= 20; i++) {
        bids.push({ price: (mid * (1 - i * 0.0001)).toFixed(6), qty: (Math.random() * 5).toFixed(4) });
        asks.push({ price: (mid * (1 + i * 0.0001)).toFixed(6), qty: (Math.random() * 5).toFixed(4) });
      }

      await updateOrderBook(symbol, bids, asks);
    }
  }, 3000);
}

// ─── Real Binance WebSocket Feed ──────────────────────────────────────────────

import WebSocket from 'ws';

const BINANCE_WS = 'wss://stream.binance.com:9443/stream';
let binanceWs: WebSocket | null = null;
let binanceReconnectTimer: NodeJS.Timeout | null = null;

export function startBinanceFeed() {
  const streams = SUPPORTED_SYMBOLS
    .map(s => `${s.toLowerCase()}@ticker`)
    .concat(SUPPORTED_SYMBOLS.map(s => `${s.toLowerCase()}@depth20@1000ms`))
    .join('/');

  const url = `${BINANCE_WS}?streams=${streams}`;

  console.log('📡 Connecting to Binance WebSocket...');

  binanceWs = new WebSocket(url);

  binanceWs.on('open', () => {
    console.log('✅ Binance WebSocket connected — live prices active');
    if (binanceReconnectTimer) { clearTimeout(binanceReconnectTimer); binanceReconnectTimer = null; }
  });

  binanceWs.on('message', async (raw: Buffer) => {
    try {
      const msg = JSON.parse(raw.toString());
      const streamName: string = msg.stream || '';
      const data = msg.data;

      if (streamName.endsWith('@ticker')) {
        const symbol = data.s as string;
        if (!SUPPORTED_SYMBOLS.includes(symbol)) return;

        const ticker: Ticker = {
          symbol,
          lastPrice:           data.c,
          priceChange:         data.p,
          priceChangePercent:  data.P,
          highPrice:           data.h,
          lowPrice:            data.l,
          volume:              data.v,
          quoteVolume:         data.q,
          openPrice:           data.o,
          closePrice:          data.c,
          ts: Date.now(),
        };
        await setTicker(ticker);

      } else if (streamName.includes('@depth')) {
        const symbol = streamName.split('@')[0].toUpperCase();
        if (!SUPPORTED_SYMBOLS.includes(symbol)) return;

        const bids: OrderBookLevel[] = (data.bids || []).map((b: string[]) => ({ price: b[0], qty: b[1] }));
        const asks: OrderBookLevel[] = (data.asks || []).map((a: string[]) => ({ price: a[0], qty: a[1] }));
        await updateOrderBook(symbol, bids, asks);
      }
    } catch { /* skip malformed messages */ }
  });

  binanceWs.on('close', () => {
    console.warn('⚠️ Binance WebSocket disconnected — reconnecting in 5s...');
    binanceReconnectTimer = setTimeout(startBinanceFeed, 5000);
  });

  binanceWs.on('error', (err: Error) => {
    console.error('Binance WS error:', err.message);
    binanceWs?.terminate();
  });
}

// Build initial kline history from Binance REST API
export async function fetchInitialKlines(symbol: string, interval: string, limit = 200) {
  try {
    const url = `https://api.binance.com/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const resp = await fetch(url);
    if (!resp.ok) return;
    const rows = await resp.json() as any[];
    for (const row of rows) {
      const kline: Kline = {
        openTime:    row[0],
        open:        row[1],
        high:        row[2],
        low:         row[3],
        close:       row[4],
        volume:      row[5],
        closeTime:   row[6],
        quoteVolume: row[7],
        trades:      row[8],
      };
      await appendKline(symbol, interval, kline);
    }
    console.log(`📊 Loaded ${rows.length} ${interval} klines for ${symbol}`);
  } catch (err: any) {
    console.warn(`fetchInitialKlines failed for ${symbol}/${interval}:`, err.message);
  }
}

export async function startRealFeed() {
  console.log('🌐 Starting real Binance market feed...');

  // Fetch initial kline history for all symbols (1h and 1d)
  for (const symbol of SUPPORTED_SYMBOLS) {
    await fetchInitialKlines(symbol, '1h', 200);
    await fetchInitialKlines(symbol, '1d', 365);
  }

  // Start live WebSocket
  startBinanceFeed();
}
