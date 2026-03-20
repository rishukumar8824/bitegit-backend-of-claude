import prisma from '../config/database';
import { getTicker } from './market.service';
import { OrderSide, OrderStatus, OrderType } from './matching.engine';
import { placeSpotOrder } from './order.service';

const LOOKBACK_DAYS = 90;
const COPIED_TRADES_LIMIT = 50;

function defaultDisplayName(email: string) {
  const base = email.split('@')[0].replace(/[^a-zA-Z0-9_]/g, '_');
  return base.slice(0, 18) || 'BitegitTrader';
}

function toNumber(value: unknown) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  return Number.isFinite(parsed) ? parsed : 0;
}

function orderStatusLabel(status: number) {
  switch (status) {
    case OrderStatus.OPEN:
      return 'open';
    case OrderStatus.PARTIAL:
      return 'partial';
    case OrderStatus.FILLED:
      return 'filled';
    case OrderStatus.CANCELLED:
      return 'cancelled';
    default:
      return 'failed';
  }
}

function tradeDirection(side: number) {
  return side === OrderSide.BUY ? 1 : -1;
}

function computeDirectionalPnl(side: number, entryPrice: number, currentPrice: number, qty: number) {
  if (entryPrice <= 0 || currentPrice <= 0 || qty <= 0) {
    return { pnl: 0, roiPct: 0, notional: 0 };
  }
  const notional = entryPrice * qty;
  const pnl = (currentPrice - entryPrice) * qty * tradeDirection(side);
  return {
    pnl,
    roiPct: notional > 0 ? (pnl / notional) * 100 : 0,
    notional,
  };
}

async function getLivePrice(symbol: string, fallback = 0) {
  const ticker = await getTicker(symbol);
  return ticker ? toNumber(ticker.lastPrice) : fallback;
}

async function ensureSeedProfiles() {
  const profileCount = await prisma.copyTraderProfile.count({
    where: { isActive: true },
  });
  if (profileCount > 0) return;

  const users = await prisma.user.findMany({
    where: {
      role: 'user',
      orders: { some: { marketType: 0 } },
    },
    select: { id: true, email: true },
    take: 10,
  });

  await Promise.all(users.map((user) =>
    prisma.copyTraderProfile.upsert({
      where: { userId: user.id },
      update: {},
      create: {
        userId: user.id,
        displayName: defaultDisplayName(user.email),
        bio: 'System-seeded trader profile',
        strategy: 'Spot momentum',
        isActive: true,
      },
    }),
  ));
}

async function buildTraderMetrics(userId: string) {
  const now = new Date();
  const lookback = new Date(now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const sevenDayStart = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);

  const [fills, follows] = await Promise.all([
    prisma.fill.findMany({
      where: { userId, createdAt: { gte: lookback } },
      orderBy: { createdAt: 'desc' },
      take: 250,
    }),
    prisma.copyFollow.findMany({
      where: { traderId: userId, status: 'active' },
      select: { fixedAmount: true, maxPerTrade: true },
    }),
  ]);

  const symbols = [...new Set(fills.map((fill) => fill.symbol))];
  const priceEntries = await Promise.all(symbols.map(async (symbol) => [symbol, await getLivePrice(symbol)] as const));
  const livePrices = new Map(priceEntries);

  let totalPnl = 0;
  let totalNotional = 0;
  let wins = 0;
  let worstRoi = 0;

  const seriesDays = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(sevenDayStart.getTime() + index * 24 * 60 * 60 * 1000);
    return date.toISOString().slice(0, 10);
  });
  const seriesMap = new Map(seriesDays.map((day) => [day, 0]));

  for (const fill of fills) {
    const currentPrice = livePrices.get(fill.symbol) || toNumber(fill.price);
    const qty = toNumber(fill.qty);
    const entryPrice = toNumber(fill.price);
    const performance = computeDirectionalPnl(fill.side, entryPrice, currentPrice, qty);

    totalPnl += performance.pnl;
    totalNotional += performance.notional;
    if (performance.pnl > 0) wins += 1;
    worstRoi = Math.min(worstRoi, performance.roiPct);

    const fillDay = fill.createdAt.toISOString().slice(0, 10);
    if (seriesMap.has(fillDay)) {
      seriesMap.set(fillDay, (seriesMap.get(fillDay) || 0) + performance.pnl);
    }
  }

  const copiers = follows.length;
  const aum = follows.reduce((sum, follow) => {
    const fixedAmount = toNumber(follow.fixedAmount);
    const maxPerTrade = toNumber(follow.maxPerTrade);
    return sum + Math.max(maxPerTrade, fixedAmount);
  }, 0);

  return {
    roiPct: totalNotional > 0 ? (totalPnl / totalNotional) * 100 : 0,
    pnl: totalPnl,
    winRatePct: fills.length > 0 ? (wins / fills.length) * 100 : 0,
    drawdownPct: Math.abs(worstRoi),
    copiers,
    aumUsdt: aum,
    totalTrades: fills.length,
    pnlSeries: seriesDays.map((day) => Number((seriesMap.get(day) || 0).toFixed(2))),
  };
}

async function hydrateCopyTrade(copyTrade: any) {
  const [order, fills, currentPrice] = await Promise.all([
    copyTrade.followerOrderId
      ? prisma.order.findUnique({
          where: { id: copyTrade.followerOrderId },
          select: { id: true, executedQty: true, status: true, price: true, createdAt: true },
        })
      : Promise.resolve(null),
    copyTrade.followerOrderId
      ? prisma.fill.findMany({
          where: { orderId: copyTrade.followerOrderId },
          orderBy: { createdAt: 'asc' },
        })
      : Promise.resolve([]),
    getLivePrice(copyTrade.symbol, toNumber(copyTrade.requestedPrice)),
  ]);

  const executedQty = order ? toNumber(order.executedQty) : 0;
  const fillQty = fills.reduce((sum, fill) => sum + toNumber(fill.qty), 0);
  const entryPrice = fillQty > 0
    ? fills.reduce((sum, fill) => sum + toNumber(fill.price) * toNumber(fill.qty), 0) / fillQty
    : toNumber(order?.price ?? copyTrade.requestedPrice);

  const performance = computeDirectionalPnl(copyTrade.side, entryPrice, currentPrice, executedQty);

  return {
    id: copyTrade.id,
    followId: copyTrade.followId,
    traderId: copyTrade.traderId,
    traderName: copyTrade.trader.copyTraderProfile?.displayName || defaultDisplayName(copyTrade.trader.email),
    traderAvatar: copyTrade.trader.copyTraderProfile?.avatarUrl || null,
    symbol: copyTrade.symbol,
    side: copyTrade.side === OrderSide.BUY ? 'Buy' : 'Sell',
    type: copyTrade.type === OrderType.MARKET ? 'Market' : 'Limit',
    status: order ? orderStatusLabel(order.status) : copyTrade.status,
    copiedAt: copyTrade.copiedAt,
    followerQty: toNumber(copyTrade.followerQty),
    masterQty: toNumber(copyTrade.masterQty),
    executedQty,
    entryPrice,
    currentPrice,
    pnl: performance.pnl,
    roiPct: performance.roiPct,
    notional: performance.notional,
    failureReason: copyTrade.failureReason,
  };
}

async function loadProfileRow(userId: string) {
  return prisma.copyTraderProfile.findUnique({
    where: { userId },
    include: {
      user: {
        select: {
          email: true,
          emailVerified: true,
          phoneVerified: true,
        },
      },
    },
  });
}

export async function listCopyTraders(currentUserId?: string, sort: string = 'roi') {
  await ensureSeedProfiles();

  const [profiles, myFollows] = await Promise.all([
    prisma.copyTraderProfile.findMany({
      where: { isActive: true },
      include: {
        user: {
          select: {
            email: true,
            emailVerified: true,
            phoneVerified: true,
          },
        },
      },
    }),
    currentUserId
      ? prisma.copyFollow.findMany({
          where: { followerId: currentUserId, status: 'active' },
          select: { traderId: true },
        })
      : Promise.resolve([]),
  ]);

  const followingSet = new Set(myFollows.map((follow) => follow.traderId));

  const traders = await Promise.all(profiles.map(async (profile) => {
    const metrics = await buildTraderMetrics(profile.userId);

    return {
      traderId: profile.userId,
      profileId: profile.id,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      bio: profile.bio,
      strategy: profile.strategy,
      profitSharePct: toNumber(profile.profitSharePct),
      minCopyAmount: toNumber(profile.minCopyAmount),
      verified: profile.user.emailVerified || profile.user.phoneVerified,
      isFollowing: followingSet.has(profile.userId),
      ...metrics,
    };
  }));

  const sorted = traders.sort((left, right) => {
    switch (sort) {
      case 'aum':
        return right.aumUsdt - left.aumUsdt;
      case 'copiers':
        return right.copiers - left.copiers;
      case 'winRate':
        return right.winRatePct - left.winRatePct;
      case 'drawdown':
        return left.drawdownPct - right.drawdownPct;
      case 'roi':
      default:
        return right.roiPct - left.roiPct;
    }
  });

  return sorted;
}

export async function getMyTraderProfile(userId: string) {
  const profile = await loadProfileRow(userId);
  if (!profile) return null;

  const metrics = await buildTraderMetrics(userId);
  return {
    traderId: profile.userId,
    displayName: profile.displayName,
    avatarUrl: profile.avatarUrl,
    bio: profile.bio,
    strategy: profile.strategy,
    profitSharePct: toNumber(profile.profitSharePct),
    minCopyAmount: toNumber(profile.minCopyAmount),
    isActive: profile.isActive,
    ...metrics,
  };
}

export async function upsertMyTraderProfile(userId: string, input: {
  displayName?: string;
  avatarUrl?: string | null;
  bio?: string | null;
  strategy?: string | null;
  profitSharePct?: number;
  minCopyAmount?: number;
  isActive?: boolean;
}) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (!user) {
    throw new Error('User not found');
  }

  await prisma.copyTraderProfile.upsert({
    where: { userId },
    update: {
      displayName: input.displayName?.trim() || undefined,
      avatarUrl: input.avatarUrl === undefined ? undefined : input.avatarUrl,
      bio: input.bio === undefined ? undefined : input.bio,
      strategy: input.strategy === undefined ? undefined : input.strategy,
      profitSharePct: input.profitSharePct ?? undefined,
      minCopyAmount: input.minCopyAmount ?? undefined,
      isActive: input.isActive ?? undefined,
    },
    create: {
      userId,
      displayName: input.displayName?.trim() || defaultDisplayName(user.email),
      avatarUrl: input.avatarUrl || null,
      bio: input.bio || null,
      strategy: input.strategy || null,
      profitSharePct: input.profitSharePct ?? 8,
      minCopyAmount: input.minCopyAmount ?? 25,
      isActive: input.isActive ?? true,
    },
  });

  return getMyTraderProfile(userId);
}

export async function followCopyTrader(userId: string, input: {
  traderId: string;
  mode: 'fixed' | 'ratio';
  amount: number;
  maxPerTrade?: number;
}) {
  if (userId === input.traderId) {
    throw new Error('You cannot follow your own trader profile');
  }

  const profile = await loadProfileRow(input.traderId);
  if (!profile || !profile.isActive) {
    throw new Error('Trader profile not available');
  }

  const minCopyAmount = toNumber(profile.minCopyAmount);
  if (input.mode === 'fixed' && input.amount < minCopyAmount) {
    throw new Error(`Minimum copy amount is ${minCopyAmount} USDT`);
  }
  if (input.mode === 'ratio' && input.amount <= 0) {
    throw new Error('Copy ratio must be greater than 0');
  }

  const data = input.mode === 'ratio'
    ? {
        mode: 'ratio',
        copyRatio: input.amount,
        fixedAmount: minCopyAmount,
        maxPerTrade: input.maxPerTrade ?? minCopyAmount,
        status: 'active',
      }
    : {
        mode: 'fixed',
        fixedAmount: input.amount,
        copyRatio: 1,
        maxPerTrade: input.maxPerTrade ?? input.amount,
        status: 'active',
      };

  await prisma.copyFollow.upsert({
    where: {
      traderId_followerId: {
        traderId: input.traderId,
        followerId: userId,
      },
    },
    update: data,
    create: {
      traderId: input.traderId,
      followerId: userId,
      ...data,
    },
  });

  return {
    success: true,
    message: `Now copying ${profile.displayName}`,
  };
}

export async function unfollowCopyTrader(userId: string, traderId: string) {
  await prisma.copyFollow.updateMany({
    where: {
      traderId,
      followerId: userId,
      status: { in: ['active', 'paused'] },
    },
    data: { status: 'stopped' },
  });

  return { success: true, message: 'Copy trading stopped for this trader' };
}

export async function listMyCopyTrades(userId: string) {
  const trades = await prisma.copyTrade.findMany({
    where: { followerId: userId },
    include: {
      follow: true,
      trader: {
        select: {
          email: true,
          copyTraderProfile: {
            select: { displayName: true, avatarUrl: true },
          },
        },
      },
    },
    orderBy: { copiedAt: 'desc' },
    take: COPIED_TRADES_LIMIT,
  });

  return Promise.all(trades.map(hydrateCopyTrade));
}

export async function listMyCopyFollows(userId: string) {
  const [follows, hydratedTrades] = await Promise.all([
    prisma.copyFollow.findMany({
      where: { followerId: userId, status: { in: ['active', 'paused'] } },
      include: {
        trader: {
          select: {
            email: true,
            copyTraderProfile: {
              select: {
                displayName: true,
                avatarUrl: true,
                bio: true,
                strategy: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    }),
    listMyCopyTrades(userId),
  ]);

  const byFollow = new Map<string, any[]>();
  for (const trade of hydratedTrades) {
    const current = byFollow.get(trade.followId) || [];
    current.push(trade as any);
    byFollow.set(trade.followId, current);
  }

  return follows.map((follow) => {
    const trades = (byFollow.get(follow.id) || []) as any[];
    const totalPnl = trades.reduce((sum, trade) => sum + toNumber(trade.pnl), 0);
    const totalNotional = trades.reduce((sum, trade) => sum + toNumber(trade.notional), 0);
    const activeTradeCount = trades.filter((trade) => ['open', 'partial', 'filled'].includes(trade.status)).length;

    return {
      id: follow.id,
      traderId: follow.traderId,
      traderName: follow.trader.copyTraderProfile?.displayName || defaultDisplayName(follow.trader.email),
      traderAvatar: follow.trader.copyTraderProfile?.avatarUrl || null,
      traderBio: follow.trader.copyTraderProfile?.bio || null,
      strategy: follow.trader.copyTraderProfile?.strategy || null,
      mode: follow.mode,
      fixedAmount: toNumber(follow.fixedAmount),
      copyRatio: toNumber(follow.copyRatio),
      maxPerTrade: toNumber(follow.maxPerTrade),
      status: follow.status,
      createdAt: follow.createdAt,
      totalCopiedTrades: trades.length,
      activeTradeCount,
      totalPnl,
      roiPct: totalNotional > 0 ? (totalPnl / totalNotional) * 100 : 0,
    };
  });
}

function computeFollowerQty(follow: {
  mode: string;
  fixedAmount: any;
  copyRatio: any;
  maxPerTrade: any;
}, masterQty: number, referencePrice: number) {
  if (masterQty <= 0 || referencePrice <= 0) return 0;

  if (follow.mode === 'ratio') {
    const rawQty = masterQty * Math.max(toNumber(follow.copyRatio), 0);
    const maxPerTrade = toNumber(follow.maxPerTrade);
    if (maxPerTrade > 0) {
      return Math.min(rawQty, maxPerTrade / referencePrice);
    }
    return rawQty;
  }

  const fixedAmount = toNumber(follow.fixedAmount);
  const maxPerTrade = toNumber(follow.maxPerTrade);
  const perTrade = maxPerTrade > 0 ? Math.min(fixedAmount, maxPerTrade) : fixedAmount;
  return perTrade / referencePrice;
}

export async function copyOrderToFollowers(input: {
  traderId: string;
  masterOrderId: string;
  symbol: string;
  side: number;
  type: number;
  qty: number;
  price?: number;
  tif?: number;
}) {
  const profile = await prisma.copyTraderProfile.findUnique({
    where: { userId: input.traderId },
    select: { isActive: true },
  });

  if (!profile?.isActive) return;

  const follows = await prisma.copyFollow.findMany({
    where: {
      traderId: input.traderId,
      status: 'active',
    },
  });

  if (follows.length === 0) return;

  const referencePrice = input.price || await getLivePrice(input.symbol);
  if (referencePrice <= 0) return;

  await Promise.all(follows.map(async (follow) => {
    const followerQty = computeFollowerQty(follow, input.qty, referencePrice);
    if (followerQty < 0.0001) {
      await prisma.copyTrade.create({
        data: {
          followId: follow.id,
          traderId: input.traderId,
          followerId: follow.followerId,
          masterOrderId: input.masterOrderId,
          symbol: input.symbol,
          side: input.side,
          type: input.type,
          masterQty: input.qty,
          followerQty,
          requestedPrice: input.price ?? null,
          status: 'skipped',
          failureReason: 'Computed follower order size was below the exchange minimum',
        },
      });
      return;
    }

    try {
      const placed = await placeSpotOrder({
        userId: follow.followerId,
        symbol: input.symbol,
        side: input.side,
        type: input.type,
        qty: Number(followerQty.toFixed(8)),
        price: input.price,
        tif: input.tif,
        clientOrderId: `copy_${input.masterOrderId.slice(0, 8)}_${follow.id.slice(0, 8)}`,
      });

      await prisma.copyTrade.create({
        data: {
          followId: follow.id,
          traderId: input.traderId,
          followerId: follow.followerId,
          masterOrderId: input.masterOrderId,
          followerOrderId: placed.orderId,
          symbol: input.symbol,
          side: input.side,
          type: input.type,
          masterQty: input.qty,
          followerQty,
          requestedPrice: input.price ?? null,
          status: orderStatusLabel(placed.status),
        },
      });
    } catch (error: any) {
      await prisma.copyTrade.create({
        data: {
          followId: follow.id,
          traderId: input.traderId,
          followerId: follow.followerId,
          masterOrderId: input.masterOrderId,
          symbol: input.symbol,
          side: input.side,
          type: input.type,
          masterQty: input.qty,
          followerQty,
          requestedPrice: input.price ?? null,
          status: 'failed',
          failureReason: error.message || 'Copy order failed',
        },
      });
    }
  }));
}
