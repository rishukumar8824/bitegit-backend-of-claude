/**
 * Admin Wallet Controller
 * ───────────────────────
 * Endpoints for managing the multi-chain wallet system:
 *  - Network enable/disable + fee config
 *  - View pending deposits (all networks)
 *  - View pending withdrawals (all networks)
 *  - Manual approve / reject withdrawals
 *  - Hot wallet balance check
 *  - Transaction log search
 */

import { Request, Response, NextFunction } from 'express';
import { body, query, param, validationResult } from 'express-validator';
import prisma from '../config/database';
import { io }   from '../server';
import {
  notifyWithdrawalApproved,
  notifyWithdrawalRejected,
} from '../services/notification.service';
import {
  sendWithdrawalProcessedEmail,
  sendWithdrawalRejectedEmail,
} from '../services/email.service';
import { safeLogAuditEvent } from '../services/audit.service';
import { resolveSecurityItemsForEntity } from '../services/risk.service';

// ─── Validation helper ────────────────────────────────────────────────────────

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

const SUPPORTED_NETWORKS = ['TRC20', 'ERC20', 'BEP20'];

// ─── GET /admin/wallet/networks ───────────────────────────────────────────────
// List all network configs with current on/off state

export async function adminListNetworks(req: Request, res: Response, next: NextFunction) {
  try {
    const configs = await prisma.networkConfig.findMany({ orderBy: { network: 'asc' } });

    // Ensure default rows exist for all supported networks
    const configMap = new Map(configs.map(c => [c.network, c]));
    const defaults: Record<string, { minDeposit: number; minWithdraw: number; withdrawFee: number; requiredConfs: number }> = {
      TRC20: { minDeposit: 1,  minWithdraw: 10, withdrawFee: 1,   requiredConfs: 1  },
      ERC20: { minDeposit: 20, minWithdraw: 20, withdrawFee: 5,   requiredConfs: 12 },
      BEP20: { minDeposit: 5,  minWithdraw: 5,  withdrawFee: 0.5, requiredConfs: 15 },
    };

    const result = await Promise.all(
      SUPPORTED_NETWORKS.map(async (net) => {
        if (configMap.has(net)) return configMap.get(net);
        // Create default row
        return prisma.networkConfig.create({
          data: { network: net, enabled: true, ...defaults[net] },
        });
      })
    );

    res.json({ success: true, data: result });
  } catch (err) { next(err); }
}

// ─── PATCH /admin/wallet/networks/:network ────────────────────────────────────
// Update network config (enable/disable, change fees, etc.)

export const updateNetworkValidation = [
  param('network').isIn(SUPPORTED_NETWORKS).withMessage('Unknown network'),
  body('enabled').optional().isBoolean(),
  body('minDeposit').optional().isFloat({ min: 0 }),
  body('minWithdraw').optional().isFloat({ min: 0 }),
  body('withdrawFee').optional().isFloat({ min: 0 }),
  body('requiredConfs').optional().isInt({ min: 1 }),
  body('rpcUrl').optional().isString(),
];

export async function adminUpdateNetwork(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { network } = req.params;
    const { enabled, minDeposit, minWithdraw, withdrawFee, requiredConfs, rpcUrl } = req.body;
    const previous = await prisma.networkConfig.findUnique({ where: { network } });

    const updated = await prisma.networkConfig.upsert({
      where: { network },
      create: {
        network,
        enabled:       enabled       ?? true,
        minDeposit:    minDeposit    ?? 1,
        minWithdraw:   minWithdraw   ?? 10,
        withdrawFee:   withdrawFee   ?? 1,
        requiredConfs: requiredConfs ?? 12,
        rpcUrl,
      },
      update: {
        ...(enabled       !== undefined && { enabled }),
        ...(minDeposit    !== undefined && { minDeposit }),
        ...(minWithdraw   !== undefined && { minWithdraw }),
        ...(withdrawFee   !== undefined && { withdrawFee }),
        ...(requiredConfs !== undefined && { requiredConfs }),
        ...(rpcUrl        !== undefined && { rpcUrl }),
      },
    });

    console.log(`⚙️  Admin updated ${network}: enabled=${updated.enabled}, fee=${updated.withdrawFee}`);

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'network_config_updated',
      entityType: 'network_config',
      entityId: network,
      metadata: {
        network,
        previous: previous
          ? {
              enabled: previous.enabled,
              minDeposit: previous.minDeposit,
              minWithdraw: previous.minWithdraw,
              withdrawFee: previous.withdrawFee,
              requiredConfs: previous.requiredConfs,
              rpcUrl: previous.rpcUrl,
            }
          : null,
        next: {
          enabled: updated.enabled,
          minDeposit: updated.minDeposit,
          minWithdraw: updated.minWithdraw,
          withdrawFee: updated.withdrawFee,
          requiredConfs: updated.requiredConfs,
          rpcUrl: updated.rpcUrl,
        },
      },
    });

    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/deposits ───────────────────────────────────────────────
// All deposits across all networks

export async function adminListDeposits(req: Request, res: Response, next: NextFunction) {
  try {
    const page    = parseInt(req.query.page    as string) || 1;
    const limit   = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const network = req.query.network as string | undefined;
    const status  = req.query.status  as string | undefined;
    const userId  = req.query.userId  as string | undefined;

    const where: any = {};
    if (network) where.network = network;
    if (status)  where.status  = status;
    if (userId)  where.userId  = userId;

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prisma.deposit.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          user: { select: { id: true, email: true } },
        },
      }),
      prisma.deposit.count({ where }),
    ]);

    // Summary counts
    const summary = await prisma.deposit.groupBy({
      by: ['network', 'status'],
      _count: { id: true },
      _sum:   { amount: true },
    });

    res.json({ success: true, data: items, total, page, pages: Math.ceil(total / limit), summary });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/withdrawals ────────────────────────────────────────────
// All withdrawals across all networks

export async function adminListWithdrawals(req: Request, res: Response, next: NextFunction) {
  try {
    const page    = parseInt(req.query.page    as string) || 1;
    const limit   = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const network = req.query.network as string | undefined;
    const status  = req.query.status  as string | undefined;
    const userId  = req.query.userId  as string | undefined;

    const where: any = {};
    if (network) where.network = network;
    if (status)  where.status  = status;
    if (userId)  where.userId  = userId;

    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      prisma.withdrawal.findMany({
        where,
        orderBy: { requestedAt: 'desc' },
        skip,
        take: limit,
        include: {
          user:     { select: { id: true, email: true, kycLevel: true } },
          whitelist: { select: { address: true, label: true } },
        },
      }),
      prisma.withdrawal.count({ where }),
    ]);

    // Summary by network + status
    const summary = await prisma.withdrawal.groupBy({
      by: ['network', 'status'],
      _count: { id: true },
      _sum:   { amount: true },
    });

    res.json({ success: true, data: items, total, page, pages: Math.ceil(total / limit), summary });
  } catch (err) { next(err); }
}

// ─── POST /admin/wallet/withdrawals/:id/approve ───────────────────────────────
// Manually approve a pending withdrawal (sets status → approved so auto-broadcaster picks it up)

export const approveWithdrawalValidation = [
  param('id').isUUID().withMessage('Invalid withdrawal ID'),
  body('note').optional().isString().trim().isLength({ max: 500 }),
];

export async function adminApproveWithdrawal(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { id }   = req.params;
    const { note } = req.body;
    const adminId = (req as any).user?.userId;

    const withdrawal = await prisma.withdrawal.findUnique({ where: { id } });
    if (!withdrawal) {
      res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Withdrawal not found' });
      return;
    }
    if (withdrawal.status !== 'pending') {
      res.status(409).json({
        success: false,
        code:    'INVALID_STATUS',
        message: `Cannot approve withdrawal in '${withdrawal.status}' status`,
      });
      return;
    }

    const updated = await prisma.withdrawal.update({
      where: { id },
      data:  {
        status:    'approved',
        adminNote: note ?? null,
      },
    });

    console.log(`✅ Admin approved withdrawal ${id} (${withdrawal.amount} ${withdrawal.currency} ${withdrawal.network})`);

    // Notify user
    await notifyWithdrawalApproved(
      withdrawal.userId,
      withdrawal.amount.toString(),
      withdrawal.network,
      withdrawal.txHash ?? '',
    ).catch(() => {});

    io.to(`user:${withdrawal.userId}`).emit('wallet:withdrawal_approved', {
      id,
      currency: withdrawal.currency,
      network:  withdrawal.network,
      amount:   withdrawal.amount.toString(),
    });

    await resolveSecurityItemsForEntity({
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      reviewedByUserId: adminId,
      reviewNote: note ? `Approved: ${note}` : 'Approved by admin',
    });

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'withdrawal_approved',
      targetUserId: withdrawal.userId,
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      metadata: {
        amount: withdrawal.amount,
        currency: withdrawal.currency,
        network: withdrawal.network,
        toAddress: withdrawal.toAddress,
        note: note ?? null,
      },
    });

    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

// ─── POST /admin/wallet/withdrawals/:id/reject ────────────────────────────────
// Reject a pending/approved withdrawal + return funds to user

export const rejectWithdrawalValidation = [
  param('id').isUUID().withMessage('Invalid withdrawal ID'),
  body('reason').isString().trim().notEmpty().withMessage('Rejection reason required'),
];

export async function adminRejectWithdrawal(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { id }     = req.params;
    const { reason } = req.body;
    const adminId = (req as any).user?.userId;

    const withdrawal = await prisma.withdrawal.findUnique({
      where: { id },
      include: { walletAccount: true },
    });
    if (!withdrawal) {
      res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Withdrawal not found' });
      return;
    }
    if (!['pending', 'approved'].includes(withdrawal.status)) {
      res.status(409).json({
        success: false,
        code:    'INVALID_STATUS',
        message: `Cannot reject withdrawal in '${withdrawal.status}' status`,
      });
      return;
    }

    // Return frozen funds to user
    await prisma.$transaction(async (tx) => {
      await tx.walletAccount.update({
        where: { id: withdrawal.walletAccountId },
        data:  { frozen: { decrement: Number(withdrawal.amount) } },
      });
      await tx.withdrawal.update({
        where: { id },
        data:  { status: 'cancelled', rejectionReason: reason },
      });
      await tx.ledgerEntry.create({
        data: {
          userId:        withdrawal.userId,
          currency:      withdrawal.currency,
          type:          'transfer_in',
          amount:        Number(withdrawal.amount),
          balanceBefore: Number(withdrawal.walletAccount.balance) - Number(withdrawal.walletAccount.frozen),
          balanceAfter:  Number(withdrawal.walletAccount.balance) - Number(withdrawal.walletAccount.frozen) + Number(withdrawal.amount),
          refType:       'withdrawal_refund',
          refId:         id,
          withdrawalId:  id,
          note:          `Withdrawal rejected by admin: ${reason}`,
        },
      });
    });

    console.log(`❌ Admin rejected withdrawal ${id} (${withdrawal.amount} ${withdrawal.currency}): ${reason}`);

    // Email + WS notification
    const user = await prisma.user.findUnique({ where: { id: withdrawal.userId }, select: { email: true } });
    if (user?.email) {
      await sendWithdrawalRejectedEmail(user.email, withdrawal.amount.toString(), withdrawal.network, reason).catch(() => {});
    }
    await notifyWithdrawalRejected(withdrawal.userId, withdrawal.amount.toString(), withdrawal.network, reason).catch(() => {});

    io.to(`user:${withdrawal.userId}`).emit('wallet:withdrawal_rejected', {
      id,
      currency: withdrawal.currency,
      network:  withdrawal.network,
      amount:   withdrawal.amount.toString(),
      reason,
    });

    await resolveSecurityItemsForEntity({
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      reviewedByUserId: adminId,
      reviewNote: `Rejected: ${reason}`,
    });

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'withdrawal_rejected',
      targetUserId: withdrawal.userId,
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      metadata: {
        amount: withdrawal.amount,
        currency: withdrawal.currency,
        network: withdrawal.network,
        toAddress: withdrawal.toAddress,
        reason,
      },
    });

    res.json({ success: true, message: 'Withdrawal rejected and funds returned to user' });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/hot-wallet ─────────────────────────────────────────────
// Show hot wallet balances for all configured networks

export async function adminGetHotWalletBalances(req: Request, res: Response, next: NextFunction) {
  try {
    const balances: Record<string, any> = {};

    // TRC20
    if (process.env.TRON_FULL_HOST) {
      try {
        const { getHotWalletBalance } = await import('../services/tron.service');
        balances.TRC20 = await getHotWalletBalance();
      } catch { balances.TRC20 = { error: 'TRON not configured' }; }
    } else {
      balances.TRC20 = { error: 'TRON_FULL_HOST not set' };
    }

    // ERC20
    if (process.env.ETH_RPC_URL) {
      try {
        const { getEvmHotWalletBalance } = await import('../services/evm.service');
        const usdt = await getEvmHotWalletBalance('ERC20');
        balances.ERC20 = { usdt };
      } catch { balances.ERC20 = { error: 'ERC20 RPC error' }; }
    } else {
      balances.ERC20 = { error: 'ETH_RPC_URL not set' };
    }

    // BEP20
    if (process.env.BSC_RPC_URL) {
      try {
        const { getEvmHotWalletBalance } = await import('../services/evm.service');
        const usdt = await getEvmHotWalletBalance('BEP20');
        balances.BEP20 = { usdt };
      } catch { balances.BEP20 = { error: 'BEP20 RPC error' }; }
    } else {
      balances.BEP20 = { error: 'BSC_RPC_URL not set' };
    }

    res.json({ success: true, data: balances });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/stats ──────────────────────────────────────────────────
// Dashboard stats: deposits/withdrawals volumes per network

export async function adminWalletStats(req: Request, res: Response, next: NextFunction) {
  try {
    const since = req.query.since
      ? new Date(req.query.since as string)
      : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // default: last 30 days

    const [depositStats, withdrawalStats, pendingDeposits, pendingWithdrawals] = await Promise.all([
      prisma.deposit.groupBy({
        by:     ['network', 'status'],
        where:  { createdAt: { gte: since } },
        _count: { id: true },
        _sum:   { amount: true },
      }),
      prisma.withdrawal.groupBy({
        by:     ['network', 'status'],
        where:  { createdAt: { gte: since } },
        _count: { id: true },
        _sum:   { amount: true },
      }),
      prisma.deposit.count({ where: { status: { in: ['pending', 'confirming'] } } }),
      prisma.withdrawal.count({ where: { status: { in: ['pending', 'approved', 'processing', 'broadcast'] } } }),
    ]);

    // Total credited deposits per network
    const credited = depositStats.filter(d => d.status === 'credited');
    const depositVolume = credited.reduce((acc, d) => {
      acc[d.network] = (acc[d.network] || 0) + Number(d._sum.amount ?? 0);
      return acc;
    }, {} as Record<string, number>);

    // Total confirmed withdrawals per network
    const confirmed = withdrawalStats.filter(w => w.status === 'confirmed');
    const withdrawalVolume = confirmed.reduce((acc, w) => {
      acc[w.network] = (acc[w.network] || 0) + Number(w._sum.amount ?? 0);
      return acc;
    }, {} as Record<string, number>);

    res.json({
      success: true,
      data: {
        period:           { since },
        pendingDeposits,
        pendingWithdrawals,
        depositVolume,
        withdrawalVolume,
        depositStats,
        withdrawalStats,
      },
    });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/generate-hot-wallet ────────────────────────────────────
// Returns BSC (BEP20) and ETH (ERC20) hot wallet addresses derived from HD mnemonic.
// Use the returned address to fund with BNB / ETH for gas before processing withdrawals.

export async function adminGenerateHotWallet(req: Request, res: Response, next: NextFunction) {
  try {
    const { generateEvmHotWallet } = await import('../services/evm.service');
    const [bep20, erc20] = await Promise.all([
      generateEvmHotWallet('BEP20').catch((e: any) => ({ network: 'BEP20', address: null, note: e.message })),
      generateEvmHotWallet('ERC20').catch((e: any) => ({ network: 'ERC20', address: null, note: e.message })),
    ]);

    res.json({
      success: true,
      data: {
        BEP20: bep20,
        ERC20: erc20,
        instructions: [
          'Fund the BEP20 hot wallet with BNB (gas for BSC withdrawals).',
          'Fund the ERC20 hot wallet with ETH (gas for Ethereum withdrawals).',
          'Also deposit USDT into the hot wallet so it can pay out user withdrawals.',
          'Add BSC_HOT_WALLET_KEY to .env if you want to use a dedicated key instead of the HD-derived one.',
        ],
      },
    });
  } catch (err) { next(err); }
}

// ─── GET /admin/wallet/user/:userId ──────────────────────────────────────────
// View a specific user's wallet accounts, deposits, withdrawals

export async function adminGetUserWallet(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = req.params;

    const [accounts, deposits, withdrawals, ledger] = await Promise.all([
      prisma.walletAccount.findMany({ where: { userId } }),
      prisma.deposit.findMany({
        where:   { userId },
        orderBy: { createdAt: 'desc' },
        take:    20,
      }),
      prisma.withdrawal.findMany({
        where:   { userId },
        orderBy: { requestedAt: 'desc' },
        take:    20,
      }),
      prisma.ledgerEntry.findMany({
        where:   { userId },
        orderBy: { createdAt: 'desc' },
        take:    20,
      }),
    ]);

    res.json({ success: true, data: { accounts, deposits, withdrawals, ledger } });
  } catch (err) { next(err); }
}
