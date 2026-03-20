import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import { getVipReferralRatePct, syncUserVipLevel } from './vip.service';

type DbClient = Prisma.TransactionClient;

function toNumber(value: unknown) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  return Number.isFinite(parsed) ? parsed : 0;
}

function maskEmail(email: string) {
  return email.replace(/(.{2}).*(@.*)/, '$1***$2');
}

async function getOrCreatePayoutWallet(tx: DbClient, userId: string, currency: string) {
  const existing = await tx.walletAccount.findFirst({
    where: { userId, currency },
    orderBy: { createdAt: 'asc' },
  });

  if (existing) return existing;

  return tx.walletAccount.create({
    data: {
      userId,
      currency,
      network: 'INTERNAL',
      address: `internal:referral:${userId}:${currency}`,
      hdIndex: -1,
    },
  });
}

export async function recordReferralCommission(tx: DbClient, input: {
  referredUserId: string;
  fillId: string;
  currency: string;
  feeAmount: number;
  marketType?: string;
  symbol?: string;
}) {
  if (input.feeAmount <= 0) return null;

  const referredUser = await tx.user.findUnique({
    where: { id: input.referredUserId },
    select: { referredById: true },
  });

  if (!referredUser?.referredById) return null;

  const [existing, referrer] = await Promise.all([
    tx.referralCommission.findUnique({
      where: {
        fillId_referrerId: {
          fillId: input.fillId,
          referrerId: referredUser.referredById,
        },
      },
    }),
    tx.user.findUnique({
      where: { id: referredUser.referredById },
      select: { id: true, vipLevel: true },
    }),
  ]);

  if (existing || !referrer) return null;

  const ratePct = getVipReferralRatePct(referrer.vipLevel);
  const amount = Number(((input.feeAmount * ratePct) / 100).toFixed(8));
  if (amount <= 0) return null;

  const payoutWallet = await getOrCreatePayoutWallet(tx, referrer.id, input.currency);
  const balanceBefore = toNumber(payoutWallet.balance);

  await tx.walletAccount.update({
    where: { id: payoutWallet.id },
    data: { balance: { increment: amount } },
  });

  const commission = await tx.referralCommission.create({
    data: {
      referrerId: referrer.id,
      referredUserId: input.referredUserId,
      fillId: input.fillId,
      currency: input.currency,
      feeAmount: amount > 0 ? input.feeAmount : 0,
      commissionRate: ratePct,
      amount,
      marketType: input.marketType || 'Spot',
      symbol: input.symbol,
      note: `Referral rebate from ${input.marketType || 'Spot'} trade`,
    },
  });

  await tx.ledgerEntry.create({
    data: {
      userId: referrer.id,
      currency: input.currency,
      type: 'referral_commission',
      amount,
      balanceBefore,
      balanceAfter: balanceBefore + amount,
      refType: 'referral_commission',
      refId: commission.id,
      note: `Referral commission from ${input.marketType || 'Spot'} trade${input.symbol ? ` ${input.symbol}` : ''}`,
    },
  });

  return {
    referrerId: referrer.id,
    currency: input.currency,
    amount,
    commissionId: commission.id,
  };
}

export async function listReferrals(userId: string, page = 1, limit = 20) {
  const [items, total] = await Promise.all([
    prisma.user.findMany({
      where: { referredById: userId },
      select: {
        id: true,
        email: true,
        createdAt: true,
        kycLevel: true,
        status: true,
        _count: { select: { orders: true, deposits: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.user.count({ where: { referredById: userId } }),
  ]);

  const userIds = items.map((item) => item.id);
  const commissionRows = userIds.length === 0
    ? []
    : await prisma.referralCommission.groupBy({
        by: ['referredUserId'],
        where: { referrerId: userId, referredUserId: { in: userIds } },
        _sum: { amount: true },
      });

  const commissionMap = new Map(
    commissionRows.map((row) => [row.referredUserId, toNumber(row._sum.amount)]),
  );

  return {
    items: items.map((item) => ({
      ...item,
      email: maskEmail(item.email),
      totalCommission: commissionMap.get(item.id)?.toFixed(4) || '0.0000',
    })),
    total,
    page,
    pages: Math.ceil(total / limit),
  };
}

export async function getReferralStats(userId: string) {
  const syncedVip = await syncUserVipLevel(userId);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { referralCode: true },
  });

  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const [totalReferrals, activeReferrals, kycVerified, volumeAgg, totalCommissions, monthCommissions] = await Promise.all([
    prisma.user.count({ where: { referredById: userId } }),
    prisma.user.count({ where: { referredById: userId, status: 'active' } }),
    prisma.user.count({ where: { referredById: userId, kycLevel: { gte: 1 } } }),
    prisma.fill.aggregate({
      where: { user: { referredById: userId } },
      _sum: { quoteQty: true },
    }),
    prisma.referralCommission.aggregate({
      where: { referrerId: userId },
      _sum: { amount: true },
    }),
    prisma.referralCommission.aggregate({
      where: { referrerId: userId, createdAt: { gte: monthStart } },
      _sum: { amount: true },
    }),
  ]);

  const appUrl = process.env.FRONTEND_URL || 'http://localhost:3001';

  return {
    referralCode: user?.referralCode,
    referralLink: `${appUrl}/register?ref=${user?.referralCode}`,
    commissionRatePct: getVipReferralRatePct(syncedVip.level),
    stats: {
      totalReferrals,
      activeReferrals,
      kycVerified,
      totalVolumeGenerated: toNumber(volumeAgg._sum.quoteQty).toFixed(2),
      totalCommissionEarned: toNumber(totalCommissions._sum.amount).toFixed(4),
      monthCommissionEarned: toNumber(monthCommissions._sum.amount).toFixed(4),
      commissionRate: `${getVipReferralRatePct(syncedVip.level)}% of trading fees`,
    },
  };
}

export async function listReferralHistory(userId: string, page = 1, limit = 20, type = 'All') {
  const where: Prisma.ReferralCommissionWhereInput = {
    referrerId: userId,
  };

  if (type !== 'All') {
    where.marketType = type;
  }

  const [items, total] = await Promise.all([
    prisma.referralCommission.findMany({
      where,
      include: {
        referredUser: { select: { email: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.referralCommission.count({ where }),
  ]);

  return {
    items: items.map((item) => ({
      id: item.id,
      createdAt: item.createdAt,
      type: item.marketType,
      symbol: item.symbol,
      referredUser: maskEmail(item.referredUser.email),
      amount: toNumber(item.amount).toFixed(4),
      currency: item.currency,
      description: `${item.marketType} fee rebate from ${maskEmail(item.referredUser.email)}${item.symbol ? ` on ${item.symbol}` : ''}`,
    })),
    total,
    page,
    pages: Math.ceil(total / limit),
  };
}
