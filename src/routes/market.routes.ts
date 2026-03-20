import { Router } from 'express';
import { tickers, ticker, orderbook, klines, symbols, orderbookBySymbol } from '../controllers/market.controller';

const router = Router();

// Public — no auth needed
router.get('/symbols',             symbols);
router.get('/tickers',             tickers);
router.get('/ticker',              ticker);
router.get('/orderbook',           orderbook);
router.get('/orderbook/:symbol',   orderbookBySymbol);   // e.g. GET /api/v1/market/orderbook/BTCUSDT
router.get('/klines',              klines);

export default router;
