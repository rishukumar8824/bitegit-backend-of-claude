import { Request, Response, NextFunction } from 'express';
import prisma from '../config/database';
import { getMarkPrice } from '../services/market.service';
import { calcUnrealisedPnl, PositionSide } from '../services/futures.engine';

const uid = (req: Request): string => (req as any).user.userId;

// ─── GET /portfolio/summary — full portfolio snapshot ────────────────────────

export async function getPortfolioSummary(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);

    // 1. Spot wallet balances
    const wallets = await prisma.walletAccount.findMany({
      where: { userId },
      select: { currency: true, network: true, balance: true, frozen: true },
    });

    // 2. Open futures positions
    const positions = await prisma.position.findMany({ where: { userId } });

    // 3. Total spot value in USDT
    let spotUSDT = 0;
    const spotAssets = wallets.map((w) => {
      const available = Number(w.balance) - Number(w.frozen);
      const frozen    = Number(w.frozen);
      let usdtValue   = available;

      if (w.currency !== 'USDT') {
        const symbol   = `${w.currency}USDT`;
        const price    = getMarkPrice(symbol) || 0;
        usdtValue      = available * price;
      }
      spotUSDT += usdtValue + (w.currency === 'USDT' ? frozen : frozen * (getMarkPrice(`${w.currency}USDT`) || 0));
      return {
        currency: w.currency,
        network:  w.network,
        balance:  Number(w.balance).toFixed(8),
        available: available.toFixed(8),
        frozen:   frozen.toFixed(8),
        usdtValue: usdtValue.toFixed(4),
      };
    });

    // 4. Futures equity
    let futuresUnrPnl = 0;
    let futuresMargin = 0;
    const futuresPositions = positions.map((p) => {
      const mark = getMarkPrice(p.symbol) || Number(p.entryPrice);
      const pnl  = calcUnrealisedPnl(p.side as PositionSide, Number(p.entryPrice), mark, Number(p.size));
      futuresUnrPnl += pnl;
      futuresMargin += Number(p.margin);
      return {
        symbol:        p.symbol,
        side:          p.side === PositionSide.LONG ? 'LONG' : 'SHORT',
        size:          Number(p.size).toFixed(8),
        entryPrice:    Number(p.entryPrice).toFixed(4),
        markPrice:     mark.toFixed(4),
        leverage:      p.leverage,
        margin:        Number(p.margin).toFixed(4),
        unrealisedPnl: pnl.toFixed(4),
        liqPrice:      Number(p.liqPrice).toFixed(4),
        roe:           (Number(p.margin) > 0 ? (pnl / Number(p.margin)) * 100 : 0).toFixed(2) + '%',
      };
    });

    const totalEquityUSDT = spotUSDT + futuresMargin + futuresUnrPnl;

    // 5. 30-day realised PnL from ledger
    const since30d = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const ledger30d = await prisma.ledgerEntry.aggregate({
      where: {
        userId,
        type:      { in: ['trade_buy', 'trade_sell', 'trade_fee', 'funding', 'liquidation'] },
        createdAt: { gte: since30d },
      },
      _sum: { amount: true },
    });

    const realisedPnl30d = Number(ledger30d._sum.amount ?? 0);

    // 6. Total trade volume 30d
    const volume30d = await prisma.fill.aggregate({
      where: { userId, createdAt: { gte: since30d } },
      _sum:  { quoteQty: true },
      _count: true,
    });

    // 7. Deposit / withdrawal totals
    const [totalDeposited, totalWithdrawn] = await Promise.all([
      prisma.deposit.aggregate({
        where: { userId, status: 'credited' },
        _sum: { amount: true },
      }),
      prisma.withdrawal.aggregate({
        where: { userId, status: { in: ['confirmed', 'broadcast'] } },
        _sum: { netAmount: true },
      }),
    ]);

    res.json({
      success: true,
      data: {
        totalEquityUSDT:     totalEquityUSDT.toFixed(4),
        spotUSDT:            spotUSDT.toFixed(4),
        futuresMargin:       futuresMargin.toFixed(4),
        futuresUnrealisedPnl: futuresUnrPnl.toFixed(4),
        realisedPnl30d:      realisedPnl30d.toFixed(4),
        tradeVolume30d:      Number(volume30d._sum.quoteQty ?? 0).toFixed(4),
        tradeCount30d:       volume30d._count,
        totalDeposited:      Number(totalDeposited._sum.amount ?? 0).toFixed(4),
        totalWithdrawn:      Number(totalWithdrawn._sum.netAmount ?? 0).toFixed(4),
        spotAssets,
        futuresPositions,
      },
    });
  } catch (err) { next(err); }
}

// ─── GET /portfolio/pnl — daily PnL chart data ───────────────────────────────

export async function getPnlHistory(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const days   = Math.min(parseInt(req.query.days as string) || 30, 90);
    const since  = new Date(Date.now() - days * 24 * 3600 * 1000);

    const ledger = await prisma.ledgerEntry.findMany({
      where: {
        userId,
        type:      { in: ['trade_buy', 'trade_sell', 'trade_fee', 'funding', 'liquidation'] },
        createdAt: { gte: since },
      },
      select: { amount: true, type: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    // Group by date
    const daily: Record<string, { date: string; pnl: number; fees: number; funding: number }> = {};

    for (const entry of ledger) {
      const date = entry.createdAt.toISOString().slice(0, 10);
      if (!daily[date]) daily[date] = { date, pnl: 0, fees: 0, funding: 0 };

      if (entry.type === 'trade_fee') {
        daily[date].fees += Number(entry.amount);
      } else if (entry.type === 'funding') {
        daily[date].funding += Number(entry.amount);
      } else {
        daily[date].pnl += Number(entry.amount);
      }
    }

    const result = Object.values(daily).map((d) => ({
      date:    d.date,
      pnl:     d.pnl.toFixed(4),
      fees:    d.fees.toFixed(4),
      funding: d.funding.toFixed(4),
      net:     (d.pnl + d.fees + d.funding).toFixed(4),
    }));

    res.json({ success: true, data: result, days });
  } catch (err) { next(err); }
}

// ─── GET /portfolio/stats — overall trading stats ────────────────────────────

export async function getTradingStats(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);

    const [fills, orders] = await Promise.all([
      prisma.fill.findMany({ where: { userId }, select: { side: true, price: true, qty: true, quoteQty: true, fee: true } }),
      prisma.order.groupBy({
        by: ['status'],
        where: { userId },
        _count: true,
      }),
    ]);

    const totalTrades   = fills.length;
    const totalVolume   = fills.reduce((s, f) => s + Number(f.quoteQty), 0);
    const totalFeesPaid = fills.reduce((s, f) => s + Number(f.fee), 0);
    const buyTrades     = fills.filter(f => f.side === 0).length;
    const sellTrades    = fills.filter(f => f.side === 1).length;

    const orderStats: Record<string, number> = {};
    for (const row of orders) {
      // Map status code to label
      const statusLabels: Record<number, string> = { 0: 'open', 1: 'partial', 2: 'filled', 3: 'cancelled', 4: 'rejected' };
      orderStats[statusLabels[row.status] || `status_${row.status}`] = row._count;
    }

    res.json({
      success: true,
      data: {
        totalTrades,
        totalVolume:   totalVolume.toFixed(4),
        totalFeesPaid: totalFeesPaid.toFixed(6),
        buyTrades,
        sellTrades,
        avgTradeSize:  totalTrades > 0 ? (totalVolume / totalTrades).toFixed(4) : '0',
        orderStats,
      },
    });
  } catch (err) { next(err); }
}
