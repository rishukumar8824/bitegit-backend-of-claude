import { NextFunction, Request, Response } from 'express';
import prisma from '../config/database';

export async function adminMonitoringOverview(req: Request, res: Response, next: NextFunction) {
  try {
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);

    const [
      activeSessions,
      activeAdminSessions,
      failedLoginAttemptsLast10Min,
      apiRequestsLast10Min,
      openSecurityEvents,
      dbCheck,
    ] = await Promise.all([
      prisma.session.findMany({
        where: { revoked: false, expiresAt: { gt: new Date() } },
        distinct: ['userId'],
        select: { userId: true },
      }),
      prisma.session.findMany({
        where: {
          revoked: false,
          expiresAt: { gt: new Date() },
          user: { role: { in: ['admin', 'superadmin'] } },
        },
        distinct: ['userId'],
        select: { userId: true },
      }),
      prisma.loginHistory.count({
        where: { success: false, ts: { gte: tenMinutesAgo } },
      }),
      prisma.apiRequestLog.count({
        where: { createdAt: { gte: tenMinutesAgo } },
      }),
      prisma.securityEvent.count({
        where: { status: { in: ['open', 'in_review'] } },
      }),
      prisma.$queryRaw`SELECT 1`,
    ]);

    res.json({
      success: true,
      activeUsers: activeSessions.length,
      activeAdmins: activeAdminSessions.length,
      failedLoginAttemptsLast10Min,
      apiRequestsLast10Min,
      openSecurityEvents,
      dbConnected: Array.isArray(dbCheck),
    });
  } catch (err) {
    next(err);
  }
}

export async function adminMonitoringApiLogs(req: Request, res: Response, next: NextFunction) {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 30, 200);
    const logs = await prisma.apiRequestLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
    });

    res.json({ success: true, logs });
  } catch (err) {
    next(err);
  }
}
