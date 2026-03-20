import { NextFunction, Request, Response } from 'express';
import { body, param, validationResult } from 'express-validator';
import prisma from '../config/database';
import { safeLogAuditEvent } from '../services/audit.service';
import {
  createComplianceFlag,
  listComplianceFlags,
  updateComplianceFlagStatus,
} from '../services/risk.service';

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export const createComplianceFlagValidation = [
  body('userId').optional().isUUID().withMessage('userId must be a valid UUID'),
  body('type').isString().trim().notEmpty().isLength({ max: 80 }),
  body('severity').isIn(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).withMessage('Invalid severity'),
  body('reason').isString().trim().notEmpty().isLength({ max: 2000 }),
];

export async function adminListComplianceFlags(req: Request, res: Response, next: NextFunction) {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 40, 200);
    const status = req.query.status ? String(req.query.status).trim() : undefined;
    const flags = await listComplianceFlags({ limit, status });
    res.json({ success: true, flags });
  } catch (err) {
    next(err);
  }
}

export async function adminCreateComplianceFlag(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const adminId = (req as any).user?.userId;
    const flag = await createComplianceFlag({
      userId: req.body.userId ? String(req.body.userId) : null,
      type: String(req.body.type).trim(),
      severity: String(req.body.severity).trim().toLowerCase(),
      reason: String(req.body.reason).trim(),
      source: 'manual',
      createdByUserId: adminId,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'compliance_flag_created',
      targetUserId: flag.userId ?? null,
      entityType: 'compliance_flag',
      entityId: flag.id,
      metadata: {
        type: flag.type,
        severity: flag.severity,
        reason: flag.reason,
        source: flag.source,
      },
    });

    res.status(201).json({ success: true, data: flag });
  } catch (err) {
    next(err);
  }
}

export const updateComplianceFlagValidation = [
  param('id').isUUID().withMessage('Invalid compliance flag ID'),
  body('status').isIn(['open', 'in_review', 'resolved', 'dismissed']).withMessage('Invalid status'),
  body('reviewNote').optional().isString().trim().isLength({ max: 1000 }),
];

export async function adminUpdateComplianceFlag(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const updated = await updateComplianceFlagStatus({
      id: req.params.id,
      status: String(req.body.status).trim(),
      reviewedByUserId: (req as any).user?.userId,
      reviewNote: req.body.reviewNote ? String(req.body.reviewNote).trim() : null,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'compliance_flag_updated',
      targetUserId: updated.userId ?? null,
      entityType: 'compliance_flag',
      entityId: updated.id,
      metadata: {
        status: updated.status,
        reviewNote: updated.reviewNote,
      },
    });

    res.json({ success: true, data: updated });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, code: 'COMPLIANCE_FLAG_NOT_FOUND', message: 'Compliance flag not found' });
      return;
    }
    next(err);
  }
}

function csvEscape(value: unknown) {
  const text = String(value ?? '');
  if (/[",\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export async function adminExportComplianceTransactionsCsv(req: Request, res: Response, next: NextFunction) {
  try {
    const withdrawals = await prisma.withdrawal.findMany({
      orderBy: { requestedAt: 'desc' },
      take: 500,
      select: {
        id: true,
        userId: true,
        currency: true,
        network: true,
        toAddress: true,
        amount: true,
        fee: true,
        netAmount: true,
        status: true,
        riskScore: true,
        riskLevel: true,
        reviewRequired: true,
        riskReasons: true,
        requestedAt: true,
        processedAt: true,
        txHash: true,
      },
    });

    const lines = [
      [
        'withdrawal_id',
        'user_id',
        'currency',
        'network',
        'to_address',
        'amount',
        'fee',
        'net_amount',
        'status',
        'risk_score',
        'risk_level',
        'review_required',
        'risk_reasons',
        'requested_at',
        'processed_at',
        'tx_hash',
      ].join(','),
      ...withdrawals.map((row) =>
        [
          row.id,
          row.userId,
          row.currency,
          row.network,
          row.toAddress,
          Number(row.amount),
          Number(row.fee),
          Number(row.netAmount),
          row.status,
          row.riskScore,
          row.riskLevel ?? '',
          row.reviewRequired,
          JSON.stringify(row.riskReasons ?? []),
          row.requestedAt.toISOString(),
          row.processedAt ? row.processedAt.toISOString() : '',
          row.txHash ?? '',
        ]
          .map(csvEscape)
          .join(',')
      ),
    ].join('\n');

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bitegit-compliance-withdrawals-${Date.now()}.csv"`);
    res.send(lines);
  } catch (err) {
    next(err);
  }
}
