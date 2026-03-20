import prisma from '../config/database';
import redis from '../config/redis';
import { io } from '../server';

// Withdrawal fee config
const WITHDRAWAL_FEES: Record<string, Record<string, string>> = {
  USDT: { TRC20: '1', ERC20: '5', BEP20: '0.5' },
  TRX:  { TRC20: '1' },
};

const MIN_WITHDRAWAL: Record<string, Record<string, string>> = {
  USDT: { TRC20: '10', ERC20: '20', BEP20: '5' },
};

// KYC-based daily withdrawal limits (in USDT equivalent)
const KYC_DAILY_LIMITS: Record<number, number> = {
  0: 0,          // Level 0: no withdrawals
  1: 10_000,     // Level 1: $10,000/day
  2: 1_000_000,  // Level 2: $1,000,000/day
};

// ─── Get all balances for user ────────────────────────────────────────────────

export async function getUserBalances(userId: string) {
  const accounts = await prisma.walletAccount.findMany({
    where: { userId },
    select: {
      currency: true,
      network: true,
      address: true,
      balance: true,
      frozen: true,
    },
  });

  return accounts.map((a) => ({
    currency: a.currency,
    network: a.network,
    address: a.address,
    balance: a.balance.toString(),
    frozen: a.frozen.toString(),
    available: (Number(a.balance) - Number(a.frozen)).toString(),
  }));
}

// ─── Request withdrawal ───────────────────────────────────────────────────────

export async function requestWithdrawal(
  userId: string,
  currency: string,
  network: string,
  toAddress: string,
  amount: string,
  options?: {
    riskScore?: number;
    riskLevel?: string | null;
    riskReasons?: unknown;
    reviewRequired?: boolean;
  }
) {
  // ── KYC level check ───────────────────────────────────────────────────────
  const user = await prisma.user.findUnique({
    where:  { id: userId },
    select: { kycLevel: true },
  });
  if (!user) throw new Error('User not found');

  const kycLevel    = user.kycLevel ?? 0;
  const dailyLimit  = KYC_DAILY_LIMITS[kycLevel] ?? 0;

  if (dailyLimit === 0) {
    throw new Error('Withdrawals require KYC verification. Please complete KYC (Level 1) first.');
  }

  // ── Daily limit enforcement ───────────────────────────────────────────────
  const today     = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD" UTC
  const amountNum = parseFloat(amount);

  const dailyRecord = await prisma.withdrawalDailyLimit.findUnique({
    where: { userId_date: { userId, date: today } },
  });
  const usedToday = dailyRecord ? Number(dailyRecord.totalUsdt) : 0;

  if (usedToday + amountNum > dailyLimit) {
    const remaining = Math.max(0, dailyLimit - usedToday).toFixed(2);
    throw new Error(
      `Daily withdrawal limit exceeded. KYC Level ${kycLevel} limit: $${dailyLimit.toLocaleString()}/day. ` +
      `Used: $${usedToday.toFixed(2)}, Remaining: $${remaining}`
    );
  }

  // ── Validate minimum ──────────────────────────────────────────────────────
  const minAmt = MIN_WITHDRAWAL[currency]?.[network];
  if (minAmt && amountNum < parseFloat(minAmt)) {
    throw new Error(`Minimum withdrawal is ${minAmt} ${currency}`);
  }

  const fee = WITHDRAWAL_FEES[currency]?.[network] ?? '1';
  const netAmount = (amountNum - parseFloat(fee)).toString();
  if (parseFloat(netAmount) <= 0) throw new Error('Amount too small after fee');

  const wallet = await prisma.walletAccount.findUnique({
    where: { userId_currency_network: { userId, currency, network } },
  });
  if (!wallet) throw new Error('Wallet account not found');

  const available = Number(wallet.balance) - Number(wallet.frozen);
  if (parseFloat(amount) > available) throw new Error('Insufficient balance');

  // Freeze funds + update daily tracker
  let createdWithdrawalId = '';

  await prisma.$transaction(async (tx) => {
    await tx.walletAccount.update({
      where: { id: wallet.id },
      data:  { frozen: { increment: amountNum } },
    });
    const withdrawal = await tx.withdrawal.create({
      data: {
        userId,
        walletAccountId: wallet.id,
        currency,
        network,
        toAddress,
        amount,
        fee,
        netAmount,
        riskScore: options?.riskScore ?? 0,
        riskLevel: options?.riskLevel ?? null,
        riskReasons: options?.riskReasons ?? [],
        reviewRequired: options?.reviewRequired ?? false,
        status: 'pending',
      },
    });
    createdWithdrawalId = withdrawal.id;
    // Update daily withdrawal tracker
    await tx.withdrawalDailyLimit.upsert({
      where:  { userId_date: { userId, date: today } },
      create: { userId, date: today, totalUsdt: amountNum },
      update: { totalUsdt: { increment: amountNum } },
    });
  });

  // Auto-approval limit: amounts <= AUTO_APPROVE_LIMIT get broadcast automatically
  // by the withdrawal processor. Larger amounts need admin approval.
  const autoLimit = parseFloat(process.env.AUTO_APPROVE_LIMIT || '500');
  const isAuto    = parseFloat(amount) <= autoLimit && !options?.reviewRequired;

  return {
    success:    true,
    withdrawalId: createdWithdrawalId,
    autoProcess: isAuto,
    message: isAuto
      ? `Withdrawal queued for auto-processing (~1-3 minutes)`
      : options?.reviewRequired
        ? 'Withdrawal submitted for manual risk review.'
      : `Withdrawal submitted. Manual review required for amounts over ${autoLimit} ${currency}.`,
  };
}

// ─── Deposit history ──────────────────────────────────────────────────────────

export async function getDepositHistory(userId: string, page: number = 1, limit: number = 20, network?: string) {
  const skip  = (page - 1) * limit;
  const where = { userId, ...(network ? { network } : {}) };
  const [items, total] = await Promise.all([
    prisma.deposit.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      select: {
        id: true,
        currency: true,
        network: true,
        amount: true,
        fee: true,
        status: true,
        confirmations: true,
        requiredConfs: true,
        txHash: true,
        fromAddress: true,
        toAddress: true,
        creditedAt: true,
        createdAt: true,
      },
    }),
    prisma.deposit.count({ where }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) };
}

// ─── Withdrawal history ───────────────────────────────────────────────────────

export async function getWithdrawalHistory(userId: string, page: number = 1, limit: number = 20, network?: string) {
  const skip  = (page - 1) * limit;
  const where = { userId, ...(network ? { network } : {}) };
  const [items, total] = await Promise.all([
    prisma.withdrawal.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      select: {
        id: true,
        currency: true,
        network: true,
        toAddress: true,
        amount: true,
        fee: true,
        netAmount: true,
        status: true,
        txHash: true,
        requestedAt: true,
        processedAt: true,
        confirmedAt: true,
      },
    }),
    prisma.withdrawal.count({ where }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) };
}

// ─── Whitelist addresses ──────────────────────────────────────────────────────

export async function addWhitelistAddress(
  userId: string,
  currency: string,
  network: string,
  address: string,
  label?: string
) {
  const existing = await prisma.whitelistAddress.findUnique({
    where: { userId_currency_network_address: { userId, currency, network, address } },
  });
  if (existing) throw new Error('Address already whitelisted');

  return prisma.whitelistAddress.create({
    data: { userId, currency, network, address, label, verified: true },
  });
}

export async function getWhitelistAddresses(userId: string, currency?: string) {
  return prisma.whitelistAddress.findMany({
    where: { userId, ...(currency ? { currency } : {}) },
    orderBy: { createdAt: 'desc' },
  });
}

export async function deleteWhitelistAddress(userId: string, id: string) {
  const addr = await prisma.whitelistAddress.findFirst({ where: { id, userId } });
  if (!addr) throw new Error('Not found');
  await prisma.whitelistAddress.delete({ where: { id } });
  return { success: true, data: addr };
}

// ─── Ledger history ───────────────────────────────────────────────────────────

export async function getLedgerHistory(userId: string, currency?: string, page: number = 1, limit: number = 50) {
  const skip = (page - 1) * limit;
  const where = { userId, ...(currency ? { currency } : {}) };

  const [items, total] = await Promise.all([
    prisma.ledgerEntry.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
    }),
    prisma.ledgerEntry.count({ where }),
  ]);

  return { items, total, page, pages: Math.ceil(total / limit) };
}

// ─── Internal transfer (user → user) ─────────────────────────────────────────

export async function internalTransfer(
  fromUserId: string,
  toUserId: string,
  currency: string,
  network: string,
  amount: string
) {
  const fromWallet = await prisma.walletAccount.findUnique({
    where: { userId_currency_network: { userId: fromUserId, currency, network } },
  });
  if (!fromWallet) throw new Error('Source wallet not found');

  const available = Number(fromWallet.balance) - Number(fromWallet.frozen);
  if (parseFloat(amount) > available) throw new Error('Insufficient balance');

  // Get or create destination wallet (network-aware)
  let toWallet: any;
  if (network === 'TRC20') {
    const { getOrCreateWallet } = await import('./tron.service');
    toWallet = await getOrCreateWallet(toUserId, currency, network);
  } else if (network === 'ERC20' || network === 'BEP20') {
    const { getOrCreateEvmWallet } = await import('./evm.service');
    toWallet = await getOrCreateEvmWallet(toUserId, currency, network);
  } else {
    throw new Error(`Unsupported network for internal transfer: ${network}`);
  }

  const amt = parseFloat(amount);

  await prisma.$transaction(async (tx) => {
    const fromBefore = Number(fromWallet.balance);
    const toBefore = Number(toWallet.balance);

    await tx.walletAccount.update({
      where: { id: fromWallet.id },
      data: { balance: { decrement: amt } },
    });
    await tx.walletAccount.update({
      where: { id: toWallet.id },
      data: { balance: { increment: amt } },
    });

    await tx.ledgerEntry.createMany({
      data: [
        {
          userId: fromUserId,
          currency,
          type: 'transfer_out',
          amount: -amt,
          balanceBefore: fromBefore,
          balanceAfter: fromBefore - amt,
          refType: 'transfer',
          note: `Transfer to ${toUserId}`,
        },
        {
          userId: toUserId,
          currency,
          type: 'transfer_in',
          amount: amt,
          balanceBefore: toBefore,
          balanceAfter: toBefore + amt,
          refType: 'transfer',
          note: `Transfer from ${fromUserId}`,
        },
      ],
    });
  });

  io.to(`user:${toUserId}`).emit('wallet:transfer_received', { currency, amount, from: fromUserId });
  return { success: true };
}
