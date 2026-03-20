import prisma from '../config/database';
import { io } from '../server';

const DAY_MS = 24 * 60 * 60 * 1000;

type EarnProductType = 'Flexible' | 'Fixed' | 'Staking';

type EarnProductDefinition = {
  code: string;
  coin: 'USDT';
  network: 'TRC20';
  name: string;
  color: string;
  type: EarnProductType;
  apyNum: number;
  minAmount: number;
  duration: string;
  lockDays?: number;
  risk: 'Low' | 'Medium' | 'High';
  tag?: string;
};

const EARN_PRODUCTS: EarnProductDefinition[] = [
  {
    code: 'USDT_FLEX',
    coin: 'USDT',
    network: 'TRC20',
    name: 'USDT Flexible Earn',
    color: '#26a17b',
    type: 'Flexible',
    apyNum: 5.2,
    minAmount: 1,
    duration: 'Flexible',
    risk: 'Low',
    tag: 'Popular',
  },
  {
    code: 'USDT_FIXED_30',
    coin: 'USDT',
    network: 'TRC20',
    name: 'USDT Fixed 30',
    color: '#26a17b',
    type: 'Fixed',
    apyNum: 7.5,
    minAmount: 100,
    duration: '30 Days',
    lockDays: 30,
    risk: 'Low',
    tag: 'Hot',
  },
  {
    code: 'USDT_STAKE_90',
    coin: 'USDT',
    network: 'TRC20',
    name: 'USDT Staking 90',
    color: '#26a17b',
    type: 'Staking',
    apyNum: 9.8,
    minAmount: 500,
    duration: '90 Days',
    lockDays: 90,
    risk: 'Low',
    tag: 'High APY',
  },
];

function findProduct(productCode: string) {
  return EARN_PRODUCTS.find((product) => product.code === productCode);
}

function formatApy(apyNum: number) {
  return `${apyNum.toFixed(2)}%`;
}

function nextUtcPayoutDate(from = new Date()) {
  return new Date(Date.UTC(
    from.getUTCFullYear(),
    from.getUTCMonth(),
    from.getUTCDate() + 1,
    0,
    5,
    0,
    0,
  ));
}

function addUtcDays(date: Date, days: number) {
  return new Date(date.getTime() + days * DAY_MS);
}

function computeDailyReward(amount: number, apyNum: number) {
  return Number(((amount * apyNum) / 100 / 365).toFixed(8));
}

function formatUsd(value: number) {
  return `$${value.toFixed(value >= 1000 ? 0 : 2)}`;
}

function mapPosition(position: {
  id: string;
  productCode: string;
  productName: string;
  type: string;
  amount: any;
  apy: any;
  status: string;
  startedAt: Date;
  lockEndsAt: Date | null;
  nextPayoutAt: Date;
  totalRewardsPaid: any;
}) {
  const canUnstake = !position.lockEndsAt || position.lockEndsAt <= new Date();

  return {
    id: position.id,
    productCode: position.productCode,
    productName: position.productName,
    type: position.type,
    amount: Number(position.amount).toFixed(6),
    apy: Number(position.apy).toFixed(2),
    status: position.status,
    startedAt: position.startedAt,
    lockEndsAt: position.lockEndsAt,
    nextPayoutAt: position.nextPayoutAt,
    totalRewardsPaid: Number(position.totalRewardsPaid).toFixed(8),
    canUnstake,
  };
}

export async function getEarnProducts(userId: string) {
  const [walletAccounts, grouped] = await Promise.all([
    prisma.walletAccount.findMany({
      where: {
        userId,
        currency: 'USDT',
        network: 'TRC20',
      },
      select: { currency: true, network: true, balance: true, frozen: true },
    }),
    prisma.earnPosition.groupBy({
      by: ['productCode'],
      where: { status: { in: ['active', 'matured'] } },
      _sum: { amount: true },
    }),
  ]);

  const wallet = walletAccounts[0];
  const availableBalance = wallet ? Number(wallet.balance) - Number(wallet.frozen) : 0;
  const tvlMap = new Map(grouped.map((item) => [item.productCode, Number(item._sum.amount || 0)]));

  return EARN_PRODUCTS.map((product) => {
    const tvlNum = tvlMap.get(product.code) || 0;

    return {
      id: product.code,
      coin: product.coin,
      name: product.name,
      color: product.color,
      network: product.network,
      type: product.type,
      apy: formatApy(product.apyNum),
      apyNum: product.apyNum,
      minAmount: `${product.minAmount} ${product.coin}`,
      duration: product.duration,
      tvl: formatUsd(tvlNum),
      tvlNum,
      risk: product.risk,
      tag: product.tag,
      availableBalance: availableBalance.toFixed(6),
      estimatedDailyPerUnit: computeDailyReward(1, product.apyNum).toFixed(8),
    };
  });
}

export async function getEarnSummary(userId: string) {
  const positions = await prisma.earnPosition.findMany({
    where: { userId, status: { in: ['active', 'matured'] } },
    select: {
      amount: true,
      apy: true,
      status: true,
      totalRewardsPaid: true,
    },
  });

  const totalStaked = positions.reduce((sum, position) => sum + Number(position.amount), 0);
  const totalRewards = positions.reduce((sum, position) => sum + Number(position.totalRewardsPaid), 0);
  const estimatedDaily = positions
    .filter((position) => position.status === 'active')
    .reduce((sum, position) => sum + computeDailyReward(Number(position.amount), Number(position.apy)), 0);

  return {
    totalStaked: totalStaked.toFixed(6),
    totalRewards: totalRewards.toFixed(8),
    estimatedDaily: estimatedDaily.toFixed(8),
    openPositions: positions.length,
  };
}

export async function getEarnPositions(userId: string) {
  const positions = await prisma.earnPosition.findMany({
    where: { userId, status: { in: ['active', 'matured'] } },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      productCode: true,
      productName: true,
      type: true,
      amount: true,
      apy: true,
      status: true,
      startedAt: true,
      lockEndsAt: true,
      nextPayoutAt: true,
      totalRewardsPaid: true,
    },
  });

  return positions.map(mapPosition);
}

export async function stakeEarnProduct(userId: string, productCode: string, amount: number) {
  const product = findProduct(productCode);
  if (!product) throw new Error('Earn product not found');
  if (amount < product.minAmount) throw new Error(`Minimum stake is ${product.minAmount} ${product.coin}`);

  const wallet = await prisma.walletAccount.findUnique({
    where: {
      userId_currency_network: {
        userId,
        currency: product.coin,
        network: product.network,
      },
    },
  });
  if (!wallet) throw new Error(`Wallet account not found for ${product.coin} ${product.network}`);

  const available = Number(wallet.balance) - Number(wallet.frozen);
  if (amount > available) throw new Error('Insufficient balance');

  const position = await prisma.$transaction(async (tx) => {
    const freshWallet = await tx.walletAccount.findUnique({
      where: { id: wallet.id },
    });
    if (!freshWallet) throw new Error('Wallet account not found');

    const before = Number(freshWallet.balance);
    const liveAvailable = before - Number(freshWallet.frozen);
    if (amount > liveAvailable) throw new Error('Insufficient balance');

    const created = await tx.earnPosition.create({
      data: {
        userId,
        walletAccountId: freshWallet.id,
        productCode: product.code,
        productName: product.name,
        currency: product.coin,
        network: product.network,
        type: product.type.toLowerCase(),
        amount,
        apy: product.apyNum,
        lockDays: product.lockDays ?? null,
        lockEndsAt: product.lockDays ? addUtcDays(new Date(), product.lockDays) : null,
        nextPayoutAt: nextUtcPayoutDate(new Date()),
      },
      select: {
        id: true,
        productCode: true,
        productName: true,
        type: true,
        amount: true,
        apy: true,
        status: true,
        startedAt: true,
        lockEndsAt: true,
        nextPayoutAt: true,
        totalRewardsPaid: true,
      },
    });

    await tx.walletAccount.update({
      where: { id: freshWallet.id },
      data: { balance: { decrement: amount } },
    });

    await tx.ledgerEntry.create({
      data: {
        userId,
        currency: product.coin,
        type: 'earn_stake',
        amount: -amount,
        balanceBefore: before,
        balanceAfter: before - amount,
        refType: 'earn_position',
        refId: created.id,
        note: `Staked into ${product.name}`,
      },
    });

    return created;
  });

  io.to(`user:${userId}`).emit('balance:update', { currency: product.coin });
  return mapPosition(position);
}

export async function unstakeEarnPosition(userId: string, positionId: string) {
  const position = await prisma.earnPosition.findFirst({
    where: { id: positionId, userId, status: { in: ['active', 'matured'] } },
    include: { walletAccount: true },
  });
  if (!position) throw new Error('Earn position not found');
  if (position.lockEndsAt && position.lockEndsAt > new Date()) {
    throw new Error(`This product is locked until ${position.lockEndsAt.toISOString()}`);
  }

  await prisma.$transaction(async (tx) => {
    const freshWallet = await tx.walletAccount.findUnique({
      where: { id: position.walletAccountId },
    });
    if (!freshWallet) throw new Error('Wallet account not found');

    const before = Number(freshWallet.balance);
    const amount = Number(position.amount);

    await tx.walletAccount.update({
      where: { id: freshWallet.id },
      data: { balance: { increment: amount } },
    });

    await tx.earnPosition.update({
      where: { id: position.id },
      data: {
        status: 'unstaked',
        unstakedAt: new Date(),
      },
    });

    await tx.ledgerEntry.create({
      data: {
        userId,
        currency: position.currency,
        type: 'earn_unstake',
        amount,
        balanceBefore: before,
        balanceAfter: before + amount,
        refType: 'earn_position',
        refId: position.id,
        note: `Unstaked principal from ${position.productName}`,
      },
    });
  });

  io.to(`user:${userId}`).emit('balance:update', { currency: position.currency });
  return { success: true, message: 'Funds returned to your wallet' };
}

async function creditEarnPayout(positionId: string, payoutAt: Date) {
  return prisma.$transaction(async (tx) => {
    const position = await tx.earnPosition.findUnique({
      where: { id: positionId },
      include: { walletAccount: true },
    });
    if (!position || position.status !== 'active') {
      return { processed: false, userId: null as string | null, currency: null as string | null };
    }

    if (position.lockEndsAt && payoutAt > position.lockEndsAt) {
      await tx.earnPosition.update({
        where: { id: position.id },
        data: { status: 'matured' },
      });
      return { processed: false, userId: position.userId, currency: position.currency };
    }

    const payoutDay = payoutAt.toISOString().slice(0, 10);
    const nextPayoutAt = addUtcDays(payoutAt, 1);
    const existing = await tx.earnPayout.findUnique({
      where: {
        positionId_payoutDay: {
          positionId: position.id,
          payoutDay,
        },
      },
    });

    if (existing) {
      await tx.earnPosition.update({
        where: { id: position.id },
        data: {
          lastPayoutAt: payoutAt,
          nextPayoutAt,
          ...(position.lockEndsAt && nextPayoutAt > position.lockEndsAt ? { status: 'matured' } : {}),
        },
      });
      return { processed: false, userId: position.userId, currency: position.currency };
    }

    const reward = computeDailyReward(Number(position.amount), Number(position.apy));
    const before = Number(position.walletAccount.balance);

    const payout = await tx.earnPayout.create({
      data: {
        positionId: position.id,
        userId: position.userId,
        currency: position.currency,
        amount: reward,
        payoutDay,
      },
    });

    await tx.walletAccount.update({
      where: { id: position.walletAccountId },
      data: { balance: { increment: reward } },
    });

    await tx.earnPosition.update({
      where: { id: position.id },
      data: {
        totalRewardsPaid: { increment: reward },
        lastPayoutAt: payoutAt,
        nextPayoutAt,
        ...(position.lockEndsAt && nextPayoutAt > position.lockEndsAt ? { status: 'matured' } : {}),
      },
    });

    await tx.ledgerEntry.create({
      data: {
        userId: position.userId,
        currency: position.currency,
        type: 'earn_reward',
        amount: reward,
        balanceBefore: before,
        balanceAfter: before + reward,
        refType: 'earn_payout',
        refId: payout.id,
        note: `Daily APY payout for ${position.productName}`,
      },
    });

    return { processed: true, userId: position.userId, currency: position.currency };
  });
}

export async function processDueEarnPayouts() {
  const now = new Date();
  const duePositions = await prisma.earnPosition.findMany({
    where: {
      status: 'active',
      nextPayoutAt: { lte: now },
    },
    select: { id: true, nextPayoutAt: true, lockEndsAt: true },
    orderBy: { nextPayoutAt: 'asc' },
  });

  let processed = 0;

  for (const duePosition of duePositions) {
    let cursor = new Date(duePosition.nextPayoutAt);

    while (cursor <= now) {
      if (duePosition.lockEndsAt && cursor > duePosition.lockEndsAt) {
        await prisma.earnPosition.update({
          where: { id: duePosition.id },
          data: { status: 'matured' },
        });
        break;
      }

      const result = await creditEarnPayout(duePosition.id, cursor);
      if (result.processed && result.userId && result.currency) {
        processed += 1;
        io.to(`user:${result.userId}`).emit('balance:update', { currency: result.currency });
      }

      cursor = addUtcDays(cursor, 1);
    }
  }

  return { processed };
}
