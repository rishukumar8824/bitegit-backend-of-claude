import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import prisma from '../config/database';
import { broadcastUSDTWithdrawal, broadcastTRXWithdrawal } from '../services/tron.service';
import { sendWithdrawalProcessedEmail, sendWithdrawalRejectedEmail } from '../services/email.service';
import { safeLogAuditEvent } from '../services/audit.service';
import { resolveSecurityItemsForEntity } from '../services/risk.service';

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── Dashboard Stats ──────────────────────────────────────────────────────────

export async function getStats(req: Request, res: Response, next: NextFunction) {
  try {
    const [
      totalUsers,
      activeUsers,
      pendingKyc,
      pendingWithdrawals,
      totalDeposits,
      totalWithdrawals,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { status: 'active' } }),
      prisma.kycSubmission.count({ where: { status: 'pending' } }),
      prisma.withdrawal.count({ where: { status: 'pending' } }),
      prisma.deposit.aggregate({ _sum: { amount: true }, where: { status: 'credited' } }),
      prisma.withdrawal.aggregate({ _sum: { netAmount: true }, where: { status: 'completed' } }),
    ]);

    res.json({
      success: true,
      data: {
        users: { total: totalUsers, active: activeUsers },
        kyc: { pending: pendingKyc },
        withdrawals: { pending: pendingWithdrawals },
        volume: {
          totalDeposited: totalDeposits._sum.amount?.toString() ?? '0',
          totalWithdrawn: totalWithdrawals._sum.netAmount?.toString() ?? '0',
        },
      },
    });
  } catch (err) { next(err); }
}

// ─── User Management ──────────────────────────────────────────────────────────

export async function listUsers(req: Request, res: Response, next: NextFunction) {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const search = req.query.search as string | undefined;
    const status = req.query.status as string | undefined;

    const where: any = {
      ...(search ? { email: { contains: search, mode: 'insensitive' } } : {}),
      ...(status ? { status } : {}),
    };

    const [items, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true, email: true, emailVerified: true,
          kycLevel: true, vipLevel: true, role: true,
          status: true, createdAt: true,
          _count: { select: { orders: true, deposits: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

export async function getUserDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: {
        id: true, email: true, emailVerified: true,
        phone: true, phoneVerified: true,
        kycLevel: true, vipLevel: true, role: true,
        status: true, suspensionReason: true, suspendedUntil: true,
        createdAt: true, updatedAt: true,
        walletAccounts: {
          select: { currency: true, network: true, address: true, balance: true, frozen: true },
        },
        kycSubmissions: {
          orderBy: { submittedAt: 'desc' }, take: 1,
          select: { id: true, status: true, submittedAt: true },
        },
        _count: { select: { orders: true, deposits: true, withdrawals: true } },
      },
    });

    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    res.json({ success: true, data: user });
  } catch (err) { next(err); }
}

export const updateUserStatusValidation = [
  body('status').isIn(['active', 'suspended', 'banned']).withMessage('Invalid status'),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
  body('suspendedUntil').optional().isISO8601(),
];

export async function updateUserStatus(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { status, reason, suspendedUntil } = req.body;
    const existing = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { id: true, email: true, status: true, suspensionReason: true, suspendedUntil: true },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    const user = await prisma.user.update({
      where: { id: req.params.id },
      data: {
        status,
        suspensionReason: reason ?? null,
        suspendedUntil: suspendedUntil ? new Date(suspendedUntil) : null,
      },
      select: { id: true, email: true, status: true },
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'user_status_updated',
      targetUserId: user.id,
      entityType: 'user',
      entityId: user.id,
      metadata: {
        previousStatus: existing.status,
        newStatus: status,
        previousSuspensionReason: existing.suspensionReason,
        newSuspensionReason: reason ?? null,
        previousSuspendedUntil: existing.suspendedUntil,
        newSuspendedUntil: suspendedUntil ?? null,
      },
    });

    res.json({ success: true, data: user });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, message: 'User not found' });
    } else { next(err); }
  }
}

export const setUserRoleValidation = [
  body('role').isIn(['user', 'admin', 'superadmin']).withMessage('Invalid role'),
];

export async function setUserRole(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const actorId = (req as any).user.userId;
    const existing = await prisma.user.findUnique({
      where: { id: req.params.id },
      select: { id: true, email: true, role: true },
    });

    if (!existing) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    // Only superadmin can grant superadmin
    if (req.body.role === 'superadmin') {
      const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { role: true } });
      if (actor?.role !== 'superadmin') {
        res.status(403).json({ success: false, message: 'Only superadmin can grant superadmin role' });
        return;
      }
    }

    const user = await prisma.user.update({
      where: { id: req.params.id },
      data: { role: req.body.role },
      select: { id: true, email: true, role: true },
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'user_role_updated',
      targetUserId: user.id,
      entityType: 'user',
      entityId: user.id,
      metadata: {
        previousRole: existing.role,
        newRole: user.role,
      },
    });

    res.json({ success: true, data: user });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, message: 'User not found' });
    } else { next(err); }
  }
}

// ─── KYC Review ───────────────────────────────────────────────────────────────

export async function listPendingKyc(req: Request, res: Response, next: NextFunction) {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const status = (req.query.status as string) || 'pending';

    const [items, total] = await Promise.all([
      prisma.kycSubmission.findMany({
        where: { status },
        include: {
          user: { select: { id: true, email: true, kycLevel: true } },
        },
        orderBy: { submittedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.kycSubmission.count({ where: { status } }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

export const reviewKycValidation = [
  body('action').isIn(['approve', 'reject']).withMessage('action must be approve or reject'),
  body('note').optional().isString().trim().isLength({ max: 1000 }),
];

export async function reviewKyc(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { action, note } = req.body;
    const reviewerId = (req as any).user.userId;

    const submission = await prisma.kycSubmission.findUnique({
      where: { id: req.params.id },
      include: { user: true },
    });

    if (!submission) {
      res.status(404).json({ success: false, message: 'KYC submission not found' });
      return;
    }
    if (submission.status !== 'pending') {
      res.status(400).json({ success: false, message: `KYC already ${submission.status}` });
      return;
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    let nextLevel   = submission.user.kycLevel ?? 0;

    await prisma.$transaction(async (tx) => {
      await tx.kycSubmission.update({
        where: { id: req.params.id },
        data: {
          status:        newStatus,
          reviewedAt:    new Date(),
          reviewerId,
          rejectionNote: action === 'reject' ? (note ?? null) : null,
        },
      });

      if (action === 'approve') {
        // Bump user's KYC level
        nextLevel = (submission.user.kycLevel ?? 0) + 1;
        await tx.user.update({ where: { id: submission.userId }, data: { kycLevel: nextLevel } });
      }
    });

    // Notify user via WebSocket + in-app notification
    try {
      const { notifyKycApproved, notifyKycRejected } = await import('../services/notification.service');
      const { io } = await import('../server');

      if (action === 'approve') {
        await notifyKycApproved(submission.userId, nextLevel);
        io.to(`user:${submission.userId}`).emit('kyc:approved', {
          level:     nextLevel,
          message:   `KYC Level ${nextLevel} approved! Your daily withdrawal limit is now $${nextLevel === 1 ? '10,000' : '1,000,000'}.`,
        });
      } else {
        await notifyKycRejected(submission.userId, note ?? 'Please resubmit with clearer documents');
        io.to(`user:${submission.userId}`).emit('kyc:rejected', {
          reason:  note ?? 'Please resubmit with clearer documents',
          message: 'Your KYC submission was rejected. Please resubmit.',
        });
      }
    } catch { /* notification failure should not block response */ }

    await safeLogAuditEvent({
      req,
      category: 'kyc',
      action: 'kyc_reviewed',
      targetUserId: submission.userId,
      entityType: 'kyc_submission',
      entityId: submission.id,
      metadata: {
        decision: action,
        note: note ?? null,
        previousStatus: submission.status,
        newStatus,
        previousKycLevel: submission.user.kycLevel,
        nextKycLevel: action === 'approve' ? nextLevel : submission.user.kycLevel,
      },
    });

    res.json({
      success: true,
      message: `KYC ${newStatus}`,
      data: {
        userId:   submission.userId,
        status:   newStatus,
        kycLevel: action === 'approve' ? nextLevel : submission.user.kycLevel,
      },
    });
  } catch (err) { next(err); }
}

// ─── Withdrawal Management ────────────────────────────────────────────────────

export async function listPendingWithdrawals(req: Request, res: Response, next: NextFunction) {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const status = (req.query.status as string) || 'pending';

    const [items, total] = await Promise.all([
      prisma.withdrawal.findMany({
        where: { status },
        include: {
          user: { select: { id: true, email: true, kycLevel: true } },
        },
        orderBy: { requestedAt: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.withdrawal.count({ where: { status } }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

export const processWithdrawalValidation = [
  body('action').isIn(['approve', 'reject']).withMessage('action must be approve or reject'),
  body('txHash').optional().isString().trim(),
  body('note').optional().isString().trim().isLength({ max: 500 }),
];

export async function processWithdrawal(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { action, txHash, note } = req.body;
    const adminId = (req as any).user.userId;

    const withdrawal = await prisma.withdrawal.findUnique({
      where: { id: req.params.id },
      include: { walletAccount: true },
    });

    if (!withdrawal) {
      res.status(404).json({ success: false, message: 'Withdrawal not found' });
      return;
    }
    if (withdrawal.status !== 'pending') {
      res.status(400).json({ success: false, message: `Withdrawal already ${withdrawal.status}` });
      return;
    }

    if (action === 'reject') {
      await prisma.$transaction(async (tx) => {
        await tx.walletAccount.update({
          where: { id: withdrawal.walletAccountId },
          data: { frozen: { decrement: parseFloat(withdrawal.amount.toString()) } },
        });
        await tx.withdrawal.update({
          where: { id: req.params.id },
          data: { status: 'rejected', processedAt: new Date(), adminNote: note ?? null },
        });
      });

      // Notify user via email (fire and forget)
      prisma.user.findUnique({ where: { id: withdrawal.userId }, select: { email: true } })
        .then(u => u && sendWithdrawalRejectedEmail(u.email, withdrawal.amount.toString(), withdrawal.currency, note))
        .catch(() => {});

      await resolveSecurityItemsForEntity({
        entityType: 'withdrawal',
        entityId: withdrawal.id,
        reviewedByUserId: adminId,
        reviewNote: note ? `Rejected: ${note}` : 'Rejected by admin',
      });

      await safeLogAuditEvent({
        req,
        actorUserId: adminId,
        category: 'wallet',
        action: 'withdrawal_reviewed',
        targetUserId: withdrawal.userId,
        entityType: 'withdrawal',
        entityId: withdrawal.id,
        metadata: {
          decision: 'reject',
          note: note ?? null,
          amount: withdrawal.amount,
          currency: withdrawal.currency,
          network: withdrawal.network,
          toAddress: withdrawal.toAddress,
        },
      });

      res.json({ success: true, message: 'Withdrawal rejected, funds unfrozen' });
      return;
    }

    // approve — broadcast on-chain first, then settle DB
    let broadcastTxHash = txHash ?? null;

    // Auto-broadcast if TRON_API_KEY is set (production mode)
    if (process.env.TRON_API_KEY && !txHash) {
      try {
        await prisma.withdrawal.update({
          where: { id: req.params.id },
          data: { status: 'processing' },
        });

        if (withdrawal.currency === 'USDT') {
          broadcastTxHash = await broadcastUSDTWithdrawal(
            withdrawal.toAddress,
            withdrawal.netAmount.toString()
          );
        } else if (withdrawal.currency === 'TRX') {
          broadcastTxHash = await broadcastTRXWithdrawal(
            withdrawal.toAddress,
            withdrawal.netAmount.toString()
          );
        }
      } catch (broadcastErr: any) {
        console.error('Broadcast failed:', broadcastErr.message);
        await prisma.withdrawal.update({
          where: { id: req.params.id },
          data: { status: 'pending', adminNote: `Broadcast failed: ${broadcastErr.message}` },
        });
        res.status(500).json({ success: false, message: `On-chain broadcast failed: ${broadcastErr.message}` });
        return;
      }
    }

    // Settle DB
    await prisma.$transaction(async (tx) => {
      const bal = Number(withdrawal.walletAccount.balance);
      const amt = parseFloat(withdrawal.amount.toString());

      await tx.walletAccount.update({
        where: { id: withdrawal.walletAccountId },
        data: { balance: { decrement: amt }, frozen: { decrement: amt } },
      });

      await tx.withdrawal.update({
        where: { id: req.params.id },
        data: {
          status: 'completed',
          txHash: broadcastTxHash,
          processedAt: new Date(),
          confirmedAt: broadcastTxHash ? new Date() : null,
        },
      });

      await tx.ledgerEntry.create({
        data: {
          userId: withdrawal.userId,
          currency: withdrawal.currency,
          type: 'withdrawal',
          amount: -amt,
          balanceBefore: bal,
          balanceAfter: bal - amt,
          refType: 'withdrawal',
          refId: withdrawal.id,
          withdrawalId: withdrawal.id,
          note: `Withdrawal to ${withdrawal.toAddress}${broadcastTxHash ? ` [${broadcastTxHash.slice(0, 16)}...]` : ''}`,
        },
      });
    });

    // Email notification (fire and forget)
    prisma.user.findUnique({ where: { id: withdrawal.userId }, select: { email: true } })
      .then(u => u && sendWithdrawalProcessedEmail(
        u.email,
        withdrawal.netAmount.toString(),
        withdrawal.currency,
        withdrawal.toAddress,
        broadcastTxHash ?? undefined
      ))
      .catch(() => {});

    await resolveSecurityItemsForEntity({
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      reviewedByUserId: adminId,
      reviewNote: note ? `Approved: ${note}` : 'Approved by admin',
    });

    await safeLogAuditEvent({
      req,
      actorUserId: adminId,
      category: 'wallet',
      action: 'withdrawal_reviewed',
      targetUserId: withdrawal.userId,
      entityType: 'withdrawal',
      entityId: withdrawal.id,
      metadata: {
        decision: 'approve',
        note: note ?? null,
        txHash: broadcastTxHash,
        amount: withdrawal.amount,
        netAmount: withdrawal.netAmount,
        currency: withdrawal.currency,
        network: withdrawal.network,
        toAddress: withdrawal.toAddress,
      },
    });

    res.json({ success: true, message: 'Withdrawal approved and processed', txHash: broadcastTxHash });
  } catch (err) { next(err); }
}

// ─── System: Adjust user balance (admin manual credit/debit) ─────────────────

export const adjustBalanceValidation = [
  body('currency').isIn(['USDT', 'TRX']).withMessage('Unsupported currency'),
  body('network').isIn(['TRC20']).withMessage('Unsupported network'),
  body('amount').isFloat().withMessage('Amount required (positive=credit, negative=debit)'),
  body('note').isString().trim().notEmpty().withMessage('Audit note required'),
];

export async function adjustBalance(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const actorUserId = (req as any).user.userId;
    const { currency, network, amount, note } = req.body;
    const amt = parseFloat(amount);

    const wallet = await prisma.walletAccount.findUnique({
      where: { userId_currency_network: { userId: req.params.id, currency, network } },
    });
    if (!wallet) {
      res.status(404).json({ success: false, message: 'Wallet not found for this user/currency/network' });
      return;
    }

    const balBefore = Number(wallet.balance);
    const balAfter = balBefore + amt;
    if (balAfter < 0) {
      res.status(400).json({ success: false, message: 'Adjustment would result in negative balance' });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.walletAccount.update({
        where: { id: wallet.id },
        data: { balance: balAfter },
      });
      await tx.ledgerEntry.create({
        data: {
          userId: req.params.id,
          currency,
          type: amt > 0 ? 'admin_credit' : 'admin_debit',
          amount: amt,
          balanceBefore: balBefore,
          balanceAfter: balAfter,
          refType: 'admin_adjustment',
          note: `[Admin] ${note}`,
        },
      });
    });

    await safeLogAuditEvent({
      req,
      actorUserId,
      category: 'wallet',
      action: 'balance_adjusted',
      targetUserId: req.params.id,
      entityType: 'wallet_account',
      entityId: wallet.id,
      metadata: {
        currency,
        network,
        adjustment: amt,
        note,
        balanceBefore: balBefore,
        balanceAfter: balAfter,
      },
    });

    res.json({ success: true, data: { balanceBefore: balBefore, balanceAfter: balAfter, adjustment: amt } });
  } catch (err) { next(err); }
}
