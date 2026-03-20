import { NextFunction, Request, Response } from 'express';
import prisma from '../config/database';

export async function listAuditLogs(req: Request, res: Response, next: NextFunction) {
  try {
    const page = Math.max(parseInt(req.query.page as string, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 50, 1), 200);
    const category = (req.query.category as string | undefined)?.trim();
    const action = (req.query.action as string | undefined)?.trim();
    const status = (req.query.status as string | undefined)?.trim();
    const actorUserId = (req.query.actorUserId as string | undefined)?.trim();
    const targetUserId = (req.query.targetUserId as string | undefined)?.trim();
    const search = (req.query.search as string | undefined)?.trim();

    const where: any = {
      ...(category ? { category } : {}),
      ...(action ? { action } : {}),
      ...(status ? { status } : {}),
      ...(actorUserId ? { actorUserId } : {}),
      ...(targetUserId ? { targetUserId } : {}),
      ...(search
        ? {
            OR: [
              { entityType: { contains: search, mode: 'insensitive' } },
              { entityId: { contains: search, mode: 'insensitive' } },
              { requestId: { contains: search, mode: 'insensitive' } },
              { action: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          actorUser: { select: { id: true, email: true, role: true } },
          targetUser: { select: { id: true, email: true, role: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.auditLog.count({ where }),
    ]);

    res.json({
      success: true,
      items,
      total,
      page,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
}

export async function getAuditLogDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const item = await prisma.auditLog.findUnique({
      where: { id: req.params.id },
      include: {
        actorUser: { select: { id: true, email: true, role: true, status: true } },
        targetUser: { select: { id: true, email: true, role: true, status: true } },
      },
    });

    if (!item) {
      res.status(404).json({ success: false, code: 'AUDIT_LOG_NOT_FOUND', message: 'Audit log not found' });
      return;
    }

    res.json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}
