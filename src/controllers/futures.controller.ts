import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import prisma from '../config/database';
import {
  openPosition, closePosition, calcUnrealisedPnl, calcLiquidationPrice,
  PositionSide, MAX_LEVERAGE, MIN_LEVERAGE, FUNDING_RATE,
} from '../services/futures.engine';
import { getMarkPrice } from '../services/market.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── POST /futures/positions — open position ──────────────────────────────────

export const openPositionValidation = [
  body('symbol').isString().toUpperCase().notEmpty(),
  body('side').isIn([0, 1]).withMessage('side: 0=LONG 1=SHORT'),
  body('sizeUSDT').isFloat({ min: 1 }).withMessage('sizeUSDT must be >= 1'),
  body('leverage').isInt({ min: MIN_LEVERAGE, max: MAX_LEVERAGE })
    .withMessage(`leverage must be ${MIN_LEVERAGE}-${MAX_LEVERAGE}`),
];

export async function openPositionHandler(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const result = await openPosition({
      userId:   uid(req),
      symbol:   req.body.symbol,
      side:     req.body.side as PositionSide,
      sizeUSDT: Number(req.body.sizeUSDT),
      leverage: Number(req.body.leverage),
    });
    res.status(201).json({ success: true, data: result });
  } catch (err: any) {
    if (err.code) {
      res.status(400).json({ success: false, code: err.code, message: err.message });
      return;
    }
    next(err);
  }
}

// ─── POST /futures/positions/:symbol/close — close position ──────────────────

export const closePositionValidation = [
  body('fraction').optional().isFloat({ min: 0.01, max: 1 }).withMessage('fraction 0.01-1'),
];

export async function closePositionHandler(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const result = await closePosition({
      userId:   uid(req),
      symbol:   req.params.symbol.toUpperCase(),
      fraction: Number(req.body.fraction ?? 1),
    });
    res.json({ success: true, data: result });
  } catch (err: any) {
    if (err.code) {
      res.status(400).json({ success: false, code: err.code, message: err.message });
      return;
    }
    next(err);
  }
}

// ─── GET /futures/positions — list open positions ─────────────────────────────

export async function getPositions(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const positions = await prisma.position.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });

    // Enrich with live mark price + updated PnL
    const enriched = positions.map((p) => {
      const mark = getMarkPrice(p.symbol) || Number(p.markPrice) || Number(p.entryPrice);
      const unrealisedPnl = calcUnrealisedPnl(p.side as PositionSide, Number(p.entryPrice), mark, Number(p.size));
      const notional = Number(p.size) * mark;
      const marginRatio = notional > 0 ? (Number(p.margin) + unrealisedPnl) / notional : 1;
      const roe = Number(p.margin) > 0 ? unrealisedPnl / Number(p.margin) : 0;

      return {
        ...p,
        markPrice:     mark,
        unrealisedPnl: unrealisedPnl.toFixed(4),
        notional:      notional.toFixed(4),
        marginRatio:   marginRatio.toFixed(4),
        roe:           (roe * 100).toFixed(2) + '%',
        sideLabel:     p.side === PositionSide.LONG ? 'LONG' : 'SHORT',
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) { next(err); }
}

// ─── PATCH /futures/positions/:symbol/leverage — adjust leverage ──────────────

export const adjustLeverageValidation = [
  body('leverage').isInt({ min: MIN_LEVERAGE, max: MAX_LEVERAGE }),
];

export async function adjustLeverage(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId   = uid(req);
    const symbol   = req.params.symbol.toUpperCase();
    const leverage = Number(req.body.leverage);

    const pos = await prisma.position.findUnique({ where: { userId_symbol: { userId, symbol } } });
    if (!pos) {
      res.status(404).json({ success: false, message: 'No open position for this symbol' });
      return;
    }

    const newLiqPrice = calcLiquidationPrice(pos.side as PositionSide, Number(pos.entryPrice), leverage);

    await prisma.position.update({
      where: { id: pos.id },
      data: { leverage, liqPrice: newLiqPrice },
    });

    res.json({ success: true, data: { symbol, leverage, liqPrice: newLiqPrice } });
  } catch (err) { next(err); }
}

// ─── PATCH /futures/positions/:symbol/tpsl — set TP/SL ───────────────────────

export const tpslValidation = [
  body('tpPrice').optional().isFloat({ min: 0 }),
  body('slPrice').optional().isFloat({ min: 0 }),
];

export async function setTpSl(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId = uid(req);
    const symbol = req.params.symbol.toUpperCase();
    const { tpPrice, slPrice } = req.body;

    const pos = await prisma.position.findUnique({ where: { userId_symbol: { userId, symbol } } });
    if (!pos) {
      res.status(404).json({ success: false, message: 'No open position' });
      return;
    }

    await prisma.position.update({
      where: { id: pos.id },
      data: {
        tpPrice: tpPrice !== undefined ? tpPrice : pos.tpPrice,
        slPrice: slPrice !== undefined ? slPrice : pos.slPrice,
      },
    });

    res.json({ success: true, data: { symbol, tpPrice, slPrice } });
  } catch (err) { next(err); }
}

// ─── GET /futures/positions/history — closed positions ledger ─────────────────

export async function getPositionHistory(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const page   = parseInt(req.query.page as string) || 1;
    const limit  = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const where = { userId, type: { in: ['liquidation', 'funding', 'trade_sell', 'trade_fee'] } };

    const [items, total] = await Promise.all([
      prisma.ledgerEntry.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.ledgerEntry.count({ where }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

// ─── GET /futures/info — funding rate, max leverage etc ──────────────────────

export async function getFuturesInfo(req: Request, res: Response) {
  const symbol = (req.query.symbol as string)?.toUpperCase();

  const info: any = {
    fundingRate: FUNDING_RATE,
    fundingInterval: '8h',
    maxLeverage: MAX_LEVERAGE,
    minLeverage: MIN_LEVERAGE,
    maintenanceMarginRate: 0.005,
    liquidationFee: 0.015,
    takerFee: 0.0005,
    makerFee: 0.0002,
  };

  if (symbol) {
    info.symbol    = symbol;
    info.markPrice = getMarkPrice(symbol);
  }

  res.json({ success: true, data: info });
}
