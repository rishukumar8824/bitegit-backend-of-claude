/**
 * BITEGIT Perpetual Futures Engine
 * ─────────────────────────────────
 * Handles: position open/close, leverage, liquidation price calc,
 * unrealized PnL, funding rate, mark price tracking, liquidation sweeper.
 */

import prisma from '../config/database';
import { io } from '../server';
import { getMarkPrice } from './market.service';

// ─── Constants ────────────────────────────────────────────────────────────────

export const MAX_LEVERAGE     = 100;
export const MIN_LEVERAGE     = 1;
export const TAKER_FEE        = 0.0005;  // 0.05%
export const MAKER_FEE        = 0.0002;  // 0.02%
export const FUNDING_INTERVAL = 8 * 60 * 60 * 1000; // 8 hours
export const FUNDING_RATE     = 0.0001;  // 0.01% per 8h (dynamic in future)
export const MAINTENANCE_MARGIN_RATE = 0.005; // 0.5%
export const LIQUIDATION_FEE  = 0.015;  // 1.5% liquidation penalty

// ─── Types ────────────────────────────────────────────────────────────────────

export enum PositionSide { LONG = 0, SHORT = 1 }

export interface OpenPositionParams {
  userId:    string;
  symbol:    string;
  side:      PositionSide;
  sizeUSDT:  number;   // notional value in USDT
  leverage:  number;   // 1-100
}

export interface ClosePositionParams {
  userId:   string;
  symbol:   string;
  fraction: number; // 0 < fraction <= 1 (1 = close 100%)
}

// ─── Core Calc Functions ──────────────────────────────────────────────────────

export function calcLiquidationPrice(
  side:       PositionSide,
  entryPrice: number,
  leverage:   number
): number {
  // Liq price = entry ± (entry * (1 - maintenance_margin) / leverage)
  const mm = MAINTENANCE_MARGIN_RATE;
  if (side === PositionSide.LONG) {
    return entryPrice * (1 - (1 / leverage) + mm);
  } else {
    return entryPrice * (1 + (1 / leverage) - mm);
  }
}

export function calcUnrealisedPnl(
  side:       PositionSide,
  entryPrice: number,
  markPrice:  number,
  size:       number   // base asset size
): number {
  if (side === PositionSide.LONG) {
    return (markPrice - entryPrice) * size;
  } else {
    return (entryPrice - markPrice) * size;
  }
}

export function calcMarginRatio(
  margin:    number,
  unrealisedPnl: number,
  notional:  number
): number {
  const equity = margin + unrealisedPnl;
  if (notional === 0) return 1;
  return equity / notional;
}

// ─── Open Position ────────────────────────────────────────────────────────────

export async function openPosition(params: OpenPositionParams) {
  const { userId, symbol, side, sizeUSDT, leverage } = params;

  if (leverage < MIN_LEVERAGE || leverage > MAX_LEVERAGE) {
    throw Object.assign(new Error(`Leverage must be ${MIN_LEVERAGE}-${MAX_LEVERAGE}x`), { code: 'INVALID_LEVERAGE' });
  }

  const markPrice = getMarkPrice(symbol);
  if (!markPrice || markPrice <= 0) {
    throw Object.assign(new Error(`No mark price for ${symbol}`), { code: 'NO_PRICE' });
  }

  // Margin = notional / leverage
  const margin    = sizeUSDT / leverage;
  const fee       = sizeUSDT * TAKER_FEE;
  const totalCost = margin + fee;

  // Check USDT balance
  const wallet = await prisma.walletAccount.findFirst({ where: { userId, currency: 'USDT' } });
  const available = wallet ? Number(wallet.balance) - Number(wallet.frozen) : 0;

  if (available < totalCost) {
    throw Object.assign(
      new Error(`Insufficient margin. Need ${totalCost.toFixed(4)} USDT (margin + fee)`),
      { code: 'INSUFFICIENT_MARGIN' }
    );
  }

  // Base asset size (contracts)
  const baseSize  = sizeUSDT / markPrice;
  const liqPrice  = calcLiquidationPrice(side, markPrice, leverage);

  // Check if position exists (incremental)
  const existingPos = await prisma.position.findUnique({
    where: { userId_symbol: { userId, symbol } },
  });

  await prisma.$transaction(async (tx) => {
    // Freeze margin + fee from USDT wallet
    await tx.walletAccount.update({
      where: { id: wallet!.id },
      data: {
        frozen:  { increment: totalCost },
        balance: { decrement: fee }, // fee is non-refundable immediately
      },
    });

    // Ledger entry for fee
    await tx.ledgerEntry.create({
      data: {
        userId,
        currency: 'USDT',
        type: 'trade_fee',
        amount: -fee,
        balanceBefore: available,
        balanceAfter:  available - fee,
        note: `Futures open fee: ${symbol} ${leverage}x`,
      },
    });

    if (existingPos && existingPos.side === side) {
      // Average up: weighted average entry price
      const prevSize  = Number(existingPos.size);
      const prevEntry = Number(existingPos.entryPrice);
      const prevMargin = Number(existingPos.margin);

      const newSize    = prevSize + baseSize;
      const newEntry   = (prevEntry * prevSize + markPrice * baseSize) / newSize;
      const newMargin  = prevMargin + margin;
      const newLiq     = calcLiquidationPrice(side, newEntry, leverage);

      await tx.position.update({
        where: { id: existingPos.id },
        data: {
          size:       newSize,
          entryPrice: newEntry,
          margin:     newMargin,
          liqPrice:   newLiq,
          markPrice:  markPrice,
          leverage,
          updatedAt:  new Date(),
        },
      });
    } else if (existingPos && existingPos.side !== side) {
      // Opposite side → close existing first, then open remainder
      // (simplified: reject for now, require closing first)
      throw Object.assign(
        new Error('Close existing position before opening opposite side'),
        { code: 'OPPOSITE_POSITION_EXISTS' }
      );
    } else {
      // New position
      await tx.position.create({
        data: {
          userId,
          symbol,
          side,
          size:       baseSize,
          entryPrice: markPrice,
          markPrice:  markPrice,
          liqPrice,
          leverage,
          margin,
          unrealisedPnl: 0,
          realisedPnl:   0,
        },
      });
    }
  });

  // Notify user
  io.to(`user:${userId}`).emit('position:opened', { symbol, side, sizeUSDT, leverage, markPrice, liqPrice });

  return { symbol, side, sizeUSDT, leverage, markPrice, baseSize, liqPrice, margin, fee };
}

// ─── Close Position ───────────────────────────────────────────────────────────

export async function closePosition(params: ClosePositionParams) {
  const { userId, symbol, fraction } = params;

  if (fraction <= 0 || fraction > 1) {
    throw Object.assign(new Error('fraction must be between 0 and 1'), { code: 'INVALID_FRACTION' });
  }

  const position = await prisma.position.findUnique({
    where: { userId_symbol: { userId, symbol } },
  });

  if (!position) {
    throw Object.assign(new Error('No open position for this symbol'), { code: 'NO_POSITION' });
  }

  const markPrice = getMarkPrice(symbol);
  if (!markPrice || markPrice <= 0) {
    throw Object.assign(new Error(`No mark price for ${symbol}`), { code: 'NO_PRICE' });
  }

  const side       = position.side as PositionSide;
  const closeSize  = Number(position.size) * fraction;
  const closedNotional = closeSize * markPrice;
  const fee        = closedNotional * TAKER_FEE;

  // PnL on closed portion
  const pnl = calcUnrealisedPnl(side, Number(position.entryPrice), markPrice, closeSize);
  const realisedPnl = pnl - fee;

  // Released margin (proportional)
  const releasedMargin = Number(position.margin) * fraction;
  const netCredit = releasedMargin + realisedPnl; // may be negative if loss

  await prisma.$transaction(async (tx) => {
    const wallet = await tx.walletAccount.findFirst({ where: { userId, currency: 'USDT' } });
    const prevBalance = wallet ? Number(wallet.balance) : 0;
    const prevFrozen  = wallet ? Number(wallet.frozen)  : 0;

    // Unfreeze margin, credit PnL, deduct fee
    await tx.walletAccount.update({
      where: { id: wallet!.id },
      data: {
        balance: { increment: Math.max(netCredit, 0) },
        frozen:  { decrement: releasedMargin },
      },
    });

    await tx.ledgerEntry.create({
      data: {
        userId,
        currency: 'USDT',
        type: realisedPnl >= 0 ? 'trade_sell' : 'trade_fee',
        amount: netCredit,
        balanceBefore: prevBalance,
        balanceAfter:  prevBalance + Math.max(netCredit, 0),
        note: `Futures close ${(fraction * 100).toFixed(0)}% ${symbol}: PnL ${realisedPnl.toFixed(4)} USDT`,
      },
    });

    if (fraction >= 1) {
      // Full close — delete position
      await tx.position.delete({ where: { id: position.id } });
    } else {
      // Partial close
      await tx.position.update({
        where: { id: position.id },
        data: {
          size:         Number(position.size) * (1 - fraction),
          margin:       Number(position.margin) * (1 - fraction),
          realisedPnl:  { increment: realisedPnl },
          markPrice,
          unrealisedPnl: calcUnrealisedPnl(
            side,
            Number(position.entryPrice),
            markPrice,
            Number(position.size) * (1 - fraction)
          ),
          updatedAt:    new Date(),
        },
      });
    }
  });

  io.to(`user:${userId}`).emit('position:closed', { symbol, fraction, realisedPnl, markPrice });

  return { symbol, fraction, realisedPnl, fee, releasedMargin, markPrice };
}

// ─── Update Mark Prices (called by market feed) ───────────────────────────────

export async function updateAllPositionPnl() {
  // Batch-update unrealised PnL for all open positions
  const positions = await prisma.position.findMany({ select: { id: true, userId: true, symbol: true, side: true, entryPrice: true, size: true } });

  for (const pos of positions) {
    const mark = getMarkPrice(pos.symbol);
    if (!mark) continue;

    const pnl = calcUnrealisedPnl(pos.side as PositionSide, Number(pos.entryPrice), mark, Number(pos.size));
    await prisma.position.update({
      where: { id: pos.id },
      data: { unrealisedPnl: pnl, markPrice: mark },
    });
  }
}

// ─── Liquidation Sweeper ──────────────────────────────────────────────────────

let liquidationRunning = false;

export async function startLiquidationEngine() {
  if (liquidationRunning) return;
  liquidationRunning = true;
  console.log('⚡ Liquidation engine started');
  setInterval(checkLiquidations, 10_000); // every 10s
}

async function checkLiquidations() {
  const positions = await prisma.position.findMany({
    select: { id: true, userId: true, symbol: true, side: true, liqPrice: true, size: true, margin: true, entryPrice: true },
  });

  for (const pos of positions) {
    const mark = getMarkPrice(pos.symbol);
    if (!mark) continue;

    const isLiquidated =
      (pos.side === PositionSide.LONG  && mark <= Number(pos.liqPrice)) ||
      (pos.side === PositionSide.SHORT && mark >= Number(pos.liqPrice));

    if (isLiquidated) {
      await liquidatePosition(pos, mark);
    }
  }
}

async function liquidatePosition(pos: any, markPrice: number) {
  console.log(`🔴 Liquidating position ${pos.id} for user ${pos.userId} at mark ${markPrice}`);

  const liqFee       = Number(pos.margin) * LIQUIDATION_FEE;
  const remaining    = Math.max(Number(pos.margin) - liqFee, 0);

  await prisma.$transaction(async (tx) => {
    // Delete position
    await tx.position.delete({ where: { id: pos.id } });

    // Unfreeze remaining margin (after liquidation fee)
    const wallet = await tx.walletAccount.findFirst({ where: { userId: pos.userId, currency: 'USDT' } });
    if (wallet) {
      await tx.walletAccount.update({
        where: { id: wallet.id },
        data: {
          frozen:  { decrement: Number(pos.margin) },
          balance: { increment: remaining },
        },
      });

      await tx.ledgerEntry.create({
        data: {
          userId:       pos.userId,
          currency:     'USDT',
          type:         'liquidation',
          amount:       -liqFee,
          balanceBefore: Number(wallet.balance),
          balanceAfter:  Number(wallet.balance) + remaining,
          note: `Liquidated ${pos.symbol} at mark price ${markPrice}`,
        },
      });
    }
  });

  // Notify user
  io.to(`user:${pos.userId}`).emit('position:liquidated', {
    symbol:    pos.symbol,
    markPrice,
    liqFee,
    remaining,
    message:   `Your ${pos.symbol} position was liquidated at $${markPrice.toFixed(2)}`,
  });
}

// ─── Funding Rate Payout ──────────────────────────────────────────────────────

let fundingRunning = false;

export async function startFundingEngine() {
  if (fundingRunning) return;
  fundingRunning = true;
  console.log('💸 Funding rate engine started');
  setInterval(processFunding, FUNDING_INTERVAL);
}

async function processFunding() {
  console.log('💸 Processing funding payments...');

  const positions = await prisma.position.findMany({
    select: { id: true, userId: true, symbol: true, side: true, size: true, entryPrice: true },
  });

  for (const pos of positions) {
    const mark = getMarkPrice(pos.symbol);
    if (!mark) continue;

    const notional     = Number(pos.size) * mark;
    const fundingAmt   = notional * FUNDING_RATE;

    // Long pays Short
    const isLong = pos.side === PositionSide.LONG;
    const amount = isLong ? -fundingAmt : +fundingAmt;

    const wallet = await prisma.walletAccount.findFirst({ where: { userId: pos.userId, currency: 'USDT' } });
    if (!wallet) continue;

    await prisma.$transaction([
      prisma.walletAccount.update({
        where: { id: wallet.id },
        data: { balance: { increment: amount } },
      }),
      prisma.ledgerEntry.create({
        data: {
          userId:       pos.userId,
          currency:     'USDT',
          type:         'funding',
          amount,
          balanceBefore: Number(wallet.balance),
          balanceAfter:  Number(wallet.balance) + amount,
          note: `Funding rate for ${pos.symbol} (${isLong ? 'long pays' : 'short receives'})`,
        },
      }),
    ]);
  }
}
