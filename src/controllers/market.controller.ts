import { Request, Response, NextFunction } from 'express';
import {
  getTicker,
  getAllTickers,
  getOrderBook,
  getKlines,
  SUPPORTED_SYMBOLS,
  SUPPORTED_INTERVALS,
} from '../services/market.service';

// GET /market/tickers
export async function tickers(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getAllTickers();
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

// GET /market/ticker?symbol=BTCUSDT
export async function ticker(req: Request, res: Response, next: NextFunction) {
  try {
    const symbol = (req.query.symbol as string)?.toUpperCase();
    if (!symbol || !SUPPORTED_SYMBOLS.includes(symbol)) {
      res.status(400).json({ success: false, message: 'Invalid or unsupported symbol' });
      return;
    }
    const data = await getTicker(symbol);
    if (!data) {
      res.status(404).json({ success: false, message: 'Ticker not available yet' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

// GET /market/orderbook?symbol=BTCUSDT&depth=20
export async function orderbook(req: Request, res: Response, next: NextFunction) {
  try {
    const symbol = (req.query.symbol as string)?.toUpperCase();
    const depth = Math.min(parseInt(req.query.depth as string) || 20, 100);

    if (!symbol || !SUPPORTED_SYMBOLS.includes(symbol)) {
      res.status(400).json({ success: false, message: 'Invalid symbol' });
      return;
    }
    const data = await getOrderBook(symbol, depth);
    if (!data) {
      res.status(404).json({ success: false, message: 'Order book not available yet' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

// GET /market/orderbook/:symbol  (e.g. /market/orderbook/BTCUSDT)
export async function orderbookBySymbol(req: Request, res: Response, next: NextFunction) {
  try {
    const symbol = (req.params.symbol as string)?.toUpperCase();
    const depth = Math.min(parseInt(req.query.depth as string) || 20, 100);

    if (!symbol || !SUPPORTED_SYMBOLS.includes(symbol)) {
      res.status(400).json({ success: false, message: 'Invalid symbol' });
      return;
    }
    const data = await getOrderBook(symbol, depth);
    if (!data) {
      res.status(404).json({ success: false, message: 'Order book not available yet' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

// GET /market/klines?symbol=BTCUSDT&interval=1m&limit=100
export async function klines(req: Request, res: Response, next: NextFunction) {
  try {
    const symbol   = (req.query.symbol as string)?.toUpperCase();
    const interval = (req.query.interval as string) || '1m';
    const limit    = Math.min(parseInt(req.query.limit as string) || 100, 500);

    if (!symbol || !SUPPORTED_SYMBOLS.includes(symbol)) {
      res.status(400).json({ success: false, message: 'Invalid symbol' });
      return;
    }
    if (!SUPPORTED_INTERVALS.includes(interval)) {
      res.status(400).json({ success: false, message: `Invalid interval. Use: ${SUPPORTED_INTERVALS.join(', ')}` });
      return;
    }
    const data = await getKlines(symbol, interval, limit);
    res.json({ success: true, symbol, interval, data });
  } catch (err) { next(err); }
}

// GET /market/symbols
export async function symbols(req: Request, res: Response) {
  res.json({
    success: true,
    data: SUPPORTED_SYMBOLS.map((s) => ({
      symbol: s,
      baseAsset: s.replace('USDT', ''),
      quoteAsset: 'USDT',
      status: 'TRADING',
      minQty: '0.0001',
      tickSize: '0.01',
    })),
  });
}
