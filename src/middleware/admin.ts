import { Request, Response, NextFunction } from 'express';
import prisma from '../config/database';
import { getClientIp } from '../utils/request';
import { getAdminIpAccessDecision, isAdminTwoFaStrictlyRequired } from '../services/admin-access.service';
import { createSecurityEvent } from '../services/risk.service';
import { sendOpsSecurityAlert } from '../services/ops-alert.service';

async function enforceAdminSecurity(req: Request, user: { id: string; email: string; role: string; totpEnabled: boolean }) {
  if (isAdminTwoFaStrictlyRequired() && !user.totpEnabled) {
    await createSecurityEvent({
      userId: user.id,
      type: 'admin_2fa_setup_required',
      severity: 'critical',
      riskScore: 95,
      title: 'Admin route blocked due to missing 2FA',
      reason: 'Admin account attempted to access privileged routes without Google Authenticator enabled',
      ipAddress: getClientIp(req),
      entityType: 'admin_route',
      entityId: user.id,
      metadata: {
        path: req.originalUrl,
        method: req.method,
      },
    }).catch(() => {});

    throw {
      status: 403,
      code: 'ADMIN_2FA_SETUP_REQUIRED',
      message: 'Admin access requires Google Authenticator to be enabled on this account.',
    };
  }

  const ipDecision = await getAdminIpAccessDecision(getClientIp(req));
  if (!ipDecision.allowed) {
    await createSecurityEvent({
      userId: user.id,
      type: 'admin_ip_not_allowed',
      severity: 'critical',
      riskScore: 90,
      title: 'Admin route blocked by IP allowlist',
      reason: 'Admin route attempted from an IP outside the allowlist',
      ipAddress: getClientIp(req),
      entityType: 'admin_route',
      entityId: user.id,
      metadata: {
        path: req.originalUrl,
        method: req.method,
      },
    }).catch(() => {});

    sendOpsSecurityAlert({
      title: 'Admin route blocked by IP allowlist',
      body: `Admin account ${user.email} attempted to access a privileged route from a non-allowlisted IP.`,
      severity: 'critical',
      metadata: {
        ip: getClientIp(req),
        path: req.originalUrl,
        method: req.method,
      },
    }).catch(() => {});

    throw {
      status: 403,
      code: 'ADMIN_IP_NOT_ALLOWED',
      message: 'This IP address is not allowed to access admin routes.',
    };
  }
}

export const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const userId = (req as any).user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, code: 'UNAUTHORIZED', message: 'Authentication required' });
    return;
  }
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, role: true, status: true, totpEnabled: true } });
    if (!user || (user.role !== 'admin' && user.role !== 'superadmin')) {
      res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Admin access required' });
      return;
    }
    if (user.status !== 'active') {
      res.status(403).json({ success: false, code: 'ADMIN_ACCOUNT_BLOCKED', message: 'Admin account is not active' });
      return;
    }
    try {
      await enforceAdminSecurity(req, user);
    } catch (error: any) {
      res.status(error.status || 403).json({ success: false, code: error.code || 'ADMIN_ACCESS_BLOCKED', message: error.message || 'Admin access blocked' });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
};

export const requireSuperAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const userId = (req as any).user?.userId;
  if (!userId) {
    res.status(401).json({ success: false, code: 'UNAUTHORIZED', message: 'Authentication required' });
    return;
  }
  try {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, role: true, status: true, totpEnabled: true } });
    if (!user || user.role !== 'superadmin') {
      res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Super admin access required' });
      return;
    }
    if (user.status !== 'active') {
      res.status(403).json({ success: false, code: 'ADMIN_ACCOUNT_BLOCKED', message: 'Super admin account is not active' });
      return;
    }
    try {
      await enforceAdminSecurity(req, user);
    } catch (error: any) {
      res.status(error.status || 403).json({ success: false, code: error.code || 'ADMIN_ACCESS_BLOCKED', message: error.message || 'Admin access blocked' });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
};
