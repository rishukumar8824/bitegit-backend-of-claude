/**
 * BITEGIT In-Memory Matching Engine
 * Price-time priority (FIFO) order book
 * Supports: Limit, Market orders | Buy, Sell sides
 * Includes: Trade settlement, fee collection, ledger entries
 */

import { v4 as uuidv4 } from 'uuid';
import prisma from '../config/database';
import { io } from '../server';
import { updateOrderBook } from './market.service';
import { recordReferralCommission } from './referral.service';
import { getVipFeeRates, syncUserVipLevel } from './vip.service';

// ─── Constants ────────────────────────────────────────────────────────────────

export const OrderSide   = { BUY: 0, SELL: 1 } as const;
export const OrderType   = { LIMIT: 0, MARKET: 1 } as const;
export const OrderStatus = { OPEN: 0, PARTIAL: 1, FILLED: 2, CANCELLED: 3, REJECTED: 4 } as const;
export const OrderTIF    = { GTC: 0, IOC: 1, FOK: 2 } as const;
export const FillRole    = { MAKER: 0, TAKER: 1 } as const;

const FEE_RATE_MAKER = 0.001; // 0.1%
const FEE_RATE_TAKER = 0.001; // 0.1%
const EXCHANGE_FEE_USER_ID = process.env.EXCHANGE_FEE_USER_ID || 'exchange-fee-pool';

// ─── Types ────────────────────────────────────────────────────────────────────

interface BookOrder {
  id: string;
  userId: string;
  price: number;
  qty: number;
  origQty: number;
  side: number;
  type: number;
  tif: number;
  ts: number;
  feeRate: number;
}

interface Trade {
  tradeId: string;
  symbol: string;
  price: number;
  qty: number;
  buyOrderId: string;
  sellOrderId: string;
  buyUserId: string;
  sellUserId: string;
  makerSide: number;  // which side was maker
  makerFeeRate: number;
  takerFeeRate: number;
  ts: number;
}

// ─── Order Book (per symbol) ──────────────────────────────────────────────────

class OrderBook {
  private bids: BookOrder[] = [];
  private asks: BookOrder[] = [];
  public trades: Trade[] = []; // captured trades during matching

  addOrder(order: BookOrder): BookOrder[] {
    this.trades = [];
    const filled: BookOrder[] = [];

    if (order.side === OrderSide.BUY) {
      this.matchBuy(order, filled);
      if (order.qty > 0 && order.type === OrderType.LIMIT && order.tif !== OrderTIF.IOC) {
        this.insertBid(order);
      }
    } else {
      this.matchSell(order, filled);
      if (order.qty > 0 && order.type === OrderType.LIMIT && order.tif !== OrderTIF.IOC) {
        this.insertAsk(order);
      }
    }

    return filled;
  }

  cancelOrder(orderId: string, side: number): boolean {
    if (side === OrderSide.BUY) {
      const idx = this.bids.findIndex(o => o.id === orderId);
      if (idx !== -1) { this.bids.splice(idx, 1); return true; }
    } else {
      const idx = this.asks.findIndex(o => o.id === orderId);
      if (idx !== -1) { this.asks.splice(idx, 1); return true; }
    }
    return false;
  }

  /** Restore a resting order (from DB on startup) without triggering matching */
  restoreOrder(order: BookOrder): void {
    if (order.side === OrderSide.BUY) {
      this.insertBid(order);
    } else {
      this.insertAsk(order);
    }
  }

  getSnapshot(depth = 20) {
    return {
      bids: this.bids.slice(0, depth).map(o => ({ price: o.price.toString(), qty: o.qty.toString() })),
      asks: this.asks.slice(0, depth).map(o => ({ price: o.price.toString(), qty: o.qty.toString() })),
    };
  }

  getBestBid(): number | null { return this.bids[0]?.price ?? null; }
  getBestAsk(): number | null { return this.asks[0]?.price ?? null; }

  private matchBuy(order: BookOrder, filled: BookOrder[]) {
    let i = 0;
    while (order.qty > 0 && i < this.asks.length) {
      const ask = this.asks[i];
      if (order.type === OrderType.LIMIT && order.price < ask.price) break;

      // Self-trade prevention: skip own orders
      if (ask.userId === order.userId) { i++; continue; }

      const execPrice = ask.price;
      const execQty = Math.min(order.qty, ask.qty);

      order.qty -= execQty;
      ask.qty -= execQty;

      this.trades.push({
        tradeId: uuidv4(),
        symbol: '',
        price: execPrice,
        qty: execQty,
        buyOrderId: order.id,
        sellOrderId: ask.id,
        buyUserId: order.userId,
        sellUserId: ask.userId,
        makerSide: OrderSide.SELL,
        makerFeeRate: ask.feeRate,
        takerFeeRate: order.feeRate,
        ts: Date.now(),
      });

      if (ask.qty === 0) {
        filled.push(ask);
        this.asks.splice(i, 1);
        // Don't increment i — next element has shifted into position i
      } else {
        i++;
      }
    }
  }

  private matchSell(order: BookOrder, filled: BookOrder[]) {
    let i = 0;
    while (order.qty > 0 && i < this.bids.length) {
      const bid = this.bids[i];
      if (order.type === OrderType.LIMIT && order.price > bid.price) break;

      // Self-trade prevention: skip own orders
      if (bid.userId === order.userId) { i++; continue; }

      const execPrice = bid.price;
      const execQty = Math.min(order.qty, bid.qty);

      order.qty -= execQty;
      bid.qty -= execQty;

      this.trades.push({
        tradeId: uuidv4(),
        symbol: '',
        price: execPrice,
        qty: execQty,
        buyOrderId: bid.id,
        sellOrderId: order.id,
        buyUserId: bid.userId,
        sellUserId: order.userId,
        makerSide: OrderSide.BUY,
        makerFeeRate: bid.feeRate,
        takerFeeRate: order.feeRate,
        ts: Date.now(),
      });

      if (bid.qty === 0) {
        filled.push(bid);
        this.bids.splice(i, 1);
        // Don't increment i — next element has shifted into position i
      } else {
        i++;
      }
    }
  }

  private insertBid(order: BookOrder) {
    let i = 0;
    while (i < this.bids.length) {
      if (order.price > this.bids[i].price) break;
      if (order.price === this.bids[i].price && order.ts < this.bids[i].ts) break;
      i++;
    }
    this.bids.splice(i, 0, order);
  }

  private insertAsk(order: BookOrder) {
    let i = 0;
    while (i < this.asks.length) {
      if (order.price < this.asks[i].price) break;
      if (order.price === this.asks[i].price && order.ts < this.asks[i].ts) break;
      i++;
    }
    this.asks.splice(i, 0, order);
  }
}

// ─── Settlement Helpers ───────────────────────────────────────────────────────

function parseSymbol(symbol: string): { base: string; quote: string } {
  // e.g. BTCUSDT → base=BTC, quote=USDT
  const quote = symbol.endsWith('USDT') ? 'USDT' : symbol.slice(-3);
  const base = symbol.replace(quote, '');
  return { base, quote };
}

async function getOrCreateInternalWallet(userId: string, currency: string) {
  const existing = await prisma.walletAccount.findFirst({
    where: { userId, currency, network: 'INTERNAL' },
  });
  if (existing) return existing;

  return prisma.walletAccount.create({
    data: { userId, currency, network: 'INTERNAL', address: `internal:${userId}:${currency}`, hdIndex: -1 },
  });
}

async function settleTrade(trade: Trade, symbol: string) {
  const { base, quote } = parseSymbol(symbol);
  const quoteAmt = trade.price * trade.qty;  // USDT buyer pays
  const baseAmt  = trade.qty;                 // BTC buyer receives

  const [
    buyerQuote,  // buyer's USDT wallet
    sellerBase,  // seller's BTC wallet
    buyerBase,   // buyer's BTC wallet
    sellerQuote, // seller's USDT wallet
    buyerUser,
    sellerUser,
  ] = await Promise.all([
    prisma.walletAccount.findFirst({ where: { userId: trade.buyUserId,  currency: quote } }),
    getOrCreateInternalWallet(trade.sellUserId, base),
    getOrCreateInternalWallet(trade.buyUserId,  base),
    prisma.walletAccount.findFirst({ where: { userId: trade.sellUserId, currency: quote } }),
    prisma.user.findUnique({ where: { id: trade.buyUserId }, select: { vipLevel: true } }),
    prisma.user.findUnique({ where: { id: trade.sellUserId }, select: { vipLevel: true } }),
  ]);

  if (!buyerQuote || !sellerQuote) {
    console.error(`settleTrade: wallet missing for trade ${trade.tradeId}`);
    return;
  }

  const buyerRates = getVipFeeRates(buyerUser?.vipLevel ?? 0);
  const sellerRates = getVipFeeRates(sellerUser?.vipLevel ?? 0);
  const buyerFeeRate = trade.makerSide === OrderSide.BUY ? buyerRates.makerRate : buyerRates.takerRate;
  const sellerFeeRate = trade.makerSide === OrderSide.SELL ? sellerRates.makerRate : sellerRates.takerRate;
  const buyerFee = quoteAmt * buyerFeeRate;
  const sellerFee = quoteAmt * sellerFeeRate;
  const buyerFillId = uuidv4();
  const sellerFillId = uuidv4();

  const referralPayouts = await prisma.$transaction(async (tx) => {
    const bqBal = Number(buyerQuote.balance);
    const sbBal = Number(sellerBase.balance);
    const bbBal = Number(buyerBase.balance);
    const sqBal = Number(sellerQuote.balance);

    // Buyer: -USDT (cost + fee), +base
    await tx.walletAccount.update({
      where: { id: buyerQuote.id },
      data: { balance: { decrement: quoteAmt + buyerFee }, frozen: { decrement: quoteAmt } },
    });
    await tx.walletAccount.update({
      where: { id: buyerBase.id },
      data: { balance: { increment: baseAmt } },
    });

    // Seller: -base, +USDT (proceeds - fee)
    await tx.walletAccount.update({
      where: { id: sellerBase.id },
      data: { balance: { decrement: baseAmt }, frozen: { decrement: baseAmt } },
    });
    await tx.walletAccount.update({
      where: { id: sellerQuote.id },
      data: { balance: { increment: quoteAmt - sellerFee } },
    });

    // Save fill records
    await tx.fill.createMany({
      data: [
        {
          id: buyerFillId,
          orderId: trade.buyOrderId,
          userId: trade.buyUserId,
          symbol,
          side: OrderSide.BUY,
          role: FillRole.TAKER,
          price: trade.price,
          qty: trade.qty,
          quoteQty: quoteAmt,
          fee: buyerFee,
          feeCurrency: quote,
        },
        {
          id: sellerFillId,
          orderId: trade.sellOrderId,
          userId: trade.sellUserId,
          symbol,
          side: OrderSide.SELL,
          role: FillRole.MAKER,
          price: trade.price,
          qty: trade.qty,
          quoteQty: quoteAmt,
          fee: sellerFee,
          feeCurrency: quote,
        },
      ],
    });

    // Ledger entries (4 entries per trade)
    await tx.ledgerEntry.createMany({
      data: [
        {
          userId: trade.buyUserId,  currency: quote, type: 'trade_buy',
          amount: -(quoteAmt + buyerFee), balanceBefore: bqBal, balanceAfter: bqBal - quoteAmt - buyerFee,
          refType: 'fill', note: `Buy ${baseAmt} ${base} @ ${trade.price}`,
        },
        {
          userId: trade.buyUserId,  currency: base, type: 'trade_receive',
          amount: baseAmt, balanceBefore: bbBal, balanceAfter: bbBal + baseAmt,
          refType: 'fill', note: `Receive ${baseAmt} ${base} from trade`,
        },
        {
          userId: trade.sellUserId, currency: base, type: 'trade_sell',
          amount: -baseAmt, balanceBefore: sbBal, balanceAfter: sbBal - baseAmt,
          refType: 'fill', note: `Sell ${baseAmt} ${base} @ ${trade.price}`,
        },
        {
          userId: trade.sellUserId, currency: quote, type: 'trade_receive',
          amount: quoteAmt - sellerFee, balanceBefore: sqBal, balanceAfter: sqBal + quoteAmt - sellerFee,
          refType: 'fill', note: `Receive ${quoteAmt - sellerFee} ${quote} from trade`,
        },
      ],
    });

    const buyerReferral = await recordReferralCommission(tx, {
      referredUserId: trade.buyUserId,
      fillId: buyerFillId,
      currency: quote,
      feeAmount: buyerFee,
      marketType: 'Spot',
      symbol,
    });
    const sellerReferral = await recordReferralCommission(tx, {
      referredUserId: trade.sellUserId,
      fillId: sellerFillId,
      currency: quote,
      feeAmount: sellerFee,
      marketType: 'Spot',
      symbol,
    });

    return [buyerReferral, sellerReferral].filter(Boolean);
  });

  // Emit balance updates to both users
  io.to(`user:${trade.buyUserId}`).emit('balance:update', { currency: quote });
  io.to(`user:${trade.buyUserId}`).emit('balance:update', { currency: base });
  io.to(`user:${trade.sellUserId}`).emit('balance:update', { currency: base });
  io.to(`user:${trade.sellUserId}`).emit('balance:update', { currency: quote });

  for (const payout of referralPayouts) {
    io.to(`user:${payout!.referrerId}`).emit('balance:update', { currency: payout!.currency });
  }

  Promise.all([
    syncUserVipLevel(trade.buyUserId),
    syncUserVipLevel(trade.sellUserId),
  ]).catch((err) => console.error('VIP sync error:', err));
}

// ─── Engine (manages all symbols) ────────────────────────────────────────────

class MatchingEngine {
  private books: Map<string, OrderBook> = new Map();

  getBook(symbol: string): OrderBook {
    if (!this.books.has(symbol)) this.books.set(symbol, new OrderBook());
    return this.books.get(symbol)!;
  }

  async placeOrder(params: {
    orderId: string;
    userId: string;
    symbol: string;
    side: number;
    type: number;
    price?: number;
    qty: number;
    tif?: number;
    feeRate?: number;
  }): Promise<{ execQty: number; avgPrice: number; status: number; trades: Trade[] }> {
    const book = this.getBook(params.symbol);

    const bookOrder: BookOrder = {
      id: params.orderId,
      userId: params.userId,
      price: params.price ?? 0,
      qty: params.qty,
      origQty: params.qty,
      side: params.side,
      type: params.type,
      tif: params.tif ?? OrderTIF.GTC,
      ts: Date.now(),
      feeRate: params.feeRate ?? FEE_RATE_TAKER,
    };

    book.addOrder(bookOrder);
    const trades = book.trades.map(t => ({ ...t, symbol: params.symbol }));

    const executedQty = params.qty - bookOrder.qty;
    const avgPrice = trades.length > 0
      ? trades.reduce((sum, t) => sum + t.price * t.qty, 0) / executedQty
      : 0;

    let status: number;
    if (bookOrder.qty === 0) status = OrderStatus.FILLED;
    else if (executedQty > 0) status = OrderStatus.PARTIAL;
    else status = OrderStatus.OPEN;

    // Settle all trades asynchronously (don't block response)
    if (trades.length > 0) {
      Promise.all(trades.map(t => settleTrade(t, params.symbol)))
        .catch(err => console.error('Trade settlement error:', err));
    }

    // Push orderbook snapshot via WebSocket
    const snap = book.getSnapshot();
    updateOrderBook(params.symbol, snap.bids as any, snap.asks as any).catch(() => {});

    // Broadcast trade events
    if (executedQty > 0) {
      io.to(`trades:${params.symbol}`).emit('trade', {
        symbol: params.symbol,
        price: avgPrice,
        qty: executedQty,
        side: params.side,
        ts: Date.now(),
      });

      io.to(`user:${params.userId}`).emit('order:update', {
        orderId: params.orderId,
        status,
        execQty: executedQty,
        avgPrice,
      });
    }

    return { execQty: executedQty, avgPrice, status, trades };
  }

  cancelOrder(symbol: string, orderId: string, side: number): boolean {
    return this.getBook(symbol).cancelOrder(orderId, side);
  }

  getOrderBook(symbol: string, depth = 20) {
    return this.getBook(symbol).getSnapshot(depth);
  }

  /** Used by initializeMatchingEngine to restore resting orders on startup */
  restoreOrder(symbol: string, order: BookOrder): void {
    this.getBook(symbol).restoreOrder(order);
  }
}

export const engine = new MatchingEngine();

/**
 * Call once at startup to hydrate in-memory order books from DB.
 * Loads all open/partial spot limit orders and inserts them into the book.
 */
export async function initializeMatchingEngine(): Promise<void> {
  try {
    const openOrders = await prisma.order.findMany({
      where: {
        marketType: 0,                          // spot only
        type: OrderType.LIMIT,                  // limit orders only (market orders are not resting)
        status: { in: [OrderStatus.OPEN, OrderStatus.PARTIAL] },
      },
      orderBy: { createdAt: 'asc' },            // FIFO ordering preserved
    });

    for (const o of openOrders) {
      const remaining = Number(o.origQty) - Number(o.executedQty);
      if (remaining <= 0) continue;

      const bookOrder: BookOrder = {
        id: o.id,
        userId: o.userId,
        price: Number(o.price!),
        qty: remaining,
        origQty: Number(o.origQty),
        side: o.side,
        type: o.type,
        tif: o.timeInForce,
        ts: o.createdAt.getTime(),
        feeRate: Number(o.feeRate ?? FEE_RATE_MAKER),
      };

      // Insert directly into the book without triggering matching (these are already resting orders)
      engine.restoreOrder(o.symbol, bookOrder);
    }

    if (openOrders.length > 0) {
      console.log(`📖 Matching engine hydrated: ${openOrders.length} open orders loaded into ${new Set(openOrders.map(o => o.symbol)).size} order books`);
    }
  } catch (err: any) {
    console.error('initializeMatchingEngine error:', err.message);
  }
}
