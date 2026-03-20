import { NextFunction, Request, Response } from 'express';
import { body, param, validationResult } from 'express-validator';
import { safeLogAuditEvent } from '../services/audit.service';
import {
  addBlockedCountry,
  addBlockedIp,
  getRiskConfig,
  listBlockedCountries,
  listBlockedIps,
  listSuspiciousEvents,
  removeBlockedCountry,
  removeBlockedIp,
  updateRiskConfig,
} from '../services/risk.service';
import {
  addAdminAllowedIp,
  listAdminAllowedIps,
  removeAdminAllowedIp,
} from '../services/admin-access.service';

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

function serializeRiskConfig(config: Awaited<ReturnType<typeof getRiskConfig>>) {
  return {
    id: config.id,
    maxLeverage: config.maxLeverage,
    maxWithdrawalAmount: Number(config.maxWithdrawalAmount),
    minWithdrawalAmount: Number(config.minWithdrawalAmount),
    amlRiskThreshold: config.amlRiskThreshold,
    velocityWindowMinutes: config.velocityWindowMinutes,
    velocityMaxWithdrawals: config.velocityMaxWithdrawals,
    autoBlockHighRiskIps: config.autoBlockHighRiskIps,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  };
}

export const updateRiskConfigValidation = [
  body('maxLeverage').optional().isInt({ min: 1, max: 1000 }),
  body('maxWithdrawalAmount').optional().isFloat({ min: 0 }),
  body('minWithdrawalAmount').optional().isFloat({ min: 0 }),
  body('amlRiskThreshold').optional().isInt({ min: 0, max: 100 }),
  body('velocityWindowMinutes').optional().isInt({ min: 1, max: 1440 }),
  body('velocityMaxWithdrawals').optional().isInt({ min: 1, max: 100 }),
  body('autoBlockHighRiskIps').optional().isBoolean(),
];

export async function adminGetRiskConfig(req: Request, res: Response, next: NextFunction) {
  try {
    const config = await getRiskConfig();
    res.json({ success: true, config: serializeRiskConfig(config) });
  } catch (err) {
    next(err);
  }
}

export async function adminUpdateRiskConfig(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const config = await updateRiskConfig({
      maxLeverage: req.body.maxLeverage !== undefined ? Number(req.body.maxLeverage) : undefined,
      maxWithdrawalAmount: req.body.maxWithdrawalAmount !== undefined ? Number(req.body.maxWithdrawalAmount) : undefined,
      minWithdrawalAmount: req.body.minWithdrawalAmount !== undefined ? Number(req.body.minWithdrawalAmount) : undefined,
      amlRiskThreshold: req.body.amlRiskThreshold !== undefined ? Number(req.body.amlRiskThreshold) : undefined,
      velocityWindowMinutes: req.body.velocityWindowMinutes !== undefined ? Number(req.body.velocityWindowMinutes) : undefined,
      velocityMaxWithdrawals: req.body.velocityMaxWithdrawals !== undefined ? Number(req.body.velocityMaxWithdrawals) : undefined,
      autoBlockHighRiskIps: req.body.autoBlockHighRiskIps !== undefined ? Boolean(req.body.autoBlockHighRiskIps) : undefined,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'risk_config_updated',
      entityType: 'risk_config',
      entityId: config.id,
      metadata: serializeRiskConfig(config),
    });

    res.json({ success: true, config: serializeRiskConfig(config) });
  } catch (err) {
    next(err);
  }
}

export const blockIpValidation = [
  body('ip').isString().trim().notEmpty().withMessage('IP address is required'),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
];

export const blockCountryValidation = [
  body('countryCode').isString().trim().isLength({ min: 2, max: 2 }).withMessage('Country code must be a 2-letter ISO code'),
  body('countryName').optional().isString().trim().isLength({ max: 120 }),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
];

export async function adminListBlockedIps(req: Request, res: Response, next: NextFunction) {
  try {
    const blockedIPs = await listBlockedIps();
    res.json({ success: true, blockedIPs });
  } catch (err) {
    next(err);
  }
}

export async function adminListBlockedCountries(req: Request, res: Response, next: NextFunction) {
  try {
    const blockedCountries = await listBlockedCountries();
    res.json({ success: true, blockedCountries });
  } catch (err) {
    next(err);
  }
}

export async function adminBlockIp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const adminId = (req as any).user?.userId;
    const entry = await addBlockedIp({
      ipAddress: String(req.body.ip).trim(),
      reason: req.body.reason ? String(req.body.reason).trim() : undefined,
      blockedByUserId: adminId,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'ip_blocked',
      entityType: 'blocked_ip',
      entityId: entry.id,
      metadata: {
        ipAddress: entry.ipAddress,
        reason: entry.reason,
      },
    });

    res.status(201).json({ success: true, data: entry });
  } catch (err) {
    next(err);
  }
}

export async function adminBlockCountry(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const adminId = (req as any).user?.userId;
    const entry = await addBlockedCountry({
      countryCode: String(req.body.countryCode).trim(),
      countryName: req.body.countryName ? String(req.body.countryName).trim() : null,
      reason: req.body.reason ? String(req.body.reason).trim() : undefined,
      blockedByUserId: adminId,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'country_blocked',
      entityType: 'blocked_country',
      entityId: entry.id,
      metadata: {
        countryCode: entry.countryCode,
        countryName: entry.countryName,
        reason: entry.reason,
      },
    });

    res.status(201).json({ success: true, data: entry });
  } catch (err) {
    next(err);
  }
}

export const unblockIpValidation = [
  param('id').isUUID().withMessage('Invalid blocked IP record ID'),
];

export const unblockCountryValidation = [
  param('id').isUUID().withMessage('Invalid blocked country record ID'),
];

export const allowAdminIpValidation = [
  body('ip').isString().trim().notEmpty().withMessage('IP address is required'),
  body('label').optional().isString().trim().isLength({ max: 80 }),
  body('note').optional().isString().trim().isLength({ max: 500 }),
];

export const removeAdminIpValidation = [
  param('id').isUUID().withMessage('Invalid admin allowlist record ID'),
];

export async function adminUnblockIp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const entry = await removeBlockedIp(req.params.id);

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'ip_unblocked',
      entityType: 'blocked_ip',
      entityId: entry.id,
      metadata: { ipAddress: entry.ipAddress },
    });

    res.json({ success: true, data: entry });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, code: 'BLOCKED_IP_NOT_FOUND', message: 'Blocked IP record not found' });
      return;
    }
    next(err);
  }
}

export async function adminUnblockCountry(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const entry = await removeBlockedCountry(req.params.id);

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'country_unblocked',
      entityType: 'blocked_country',
      entityId: entry.id,
      metadata: {
        countryCode: entry.countryCode,
        countryName: entry.countryName,
      },
    });

    res.json({ success: true, data: entry });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, code: 'BLOCKED_COUNTRY_NOT_FOUND', message: 'Blocked country record not found' });
      return;
    }
    next(err);
  }
}

export async function adminListAdminAllowedIps(req: Request, res: Response, next: NextFunction) {
  try {
    const allowedIps = await listAdminAllowedIps();
    res.json({ success: true, allowedIps });
  } catch (err) {
    next(err);
  }
}

export async function adminAllowAdminIp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const adminId = (req as any).user?.userId;
    const entry = await addAdminAllowedIp({
      ipAddress: String(req.body.ip).trim(),
      label: req.body.label ? String(req.body.label).trim() : null,
      note: req.body.note ? String(req.body.note).trim() : null,
      createdByUserId: adminId,
    });

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'admin_ip_allowlisted',
      entityType: 'admin_allowed_ip',
      entityId: entry.id,
      metadata: {
        ipAddress: entry.ipAddress,
        label: entry.label,
        note: entry.note,
      },
    });

    res.status(201).json({ success: true, data: entry });
  } catch (err) {
    next(err);
  }
}

export async function adminRemoveAdminIp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const entry = await removeAdminAllowedIp(req.params.id);

    await safeLogAuditEvent({
      req,
      category: 'admin',
      action: 'admin_ip_allowlist_removed',
      entityType: 'admin_allowed_ip',
      entityId: entry.id,
      metadata: {
        ipAddress: entry.ipAddress,
        label: entry.label,
      },
    });

    res.json({ success: true, data: entry });
  } catch (err: any) {
    if (err.code === 'P2025') {
      res.status(404).json({ success: false, code: 'ADMIN_ALLOWED_IP_NOT_FOUND', message: 'Admin allowlist record not found' });
      return;
    }
    next(err);
  }
}

export async function adminListSuspiciousActivity(req: Request, res: Response, next: NextFunction) {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 20, 100);
    const events = await listSuspiciousEvents(limit);

    res.json({
      success: true,
      alerts: events.map((event) => ({
        id: event.id,
        userId: event.userId,
        type: event.type,
        severity: String(event.severity || '').toUpperCase(),
        status: event.status,
        title: event.title,
        reason: event.reason,
        entityType: event.entityType,
        entityId: event.entityId,
        riskScore: event.riskScore,
        metadata: event.metadata,
        createdAt: event.createdAt,
      })),
    });
  } catch (err) {
    next(err);
  }
}
