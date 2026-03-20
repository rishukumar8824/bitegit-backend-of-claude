import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import prisma from '../config/database';
import { registerPushToken } from '../services/push.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── GET /notifications — paginated list ─────────────────────────────────────

export async function getNotifications(req: Request, res: Response, next: NextFunction) {
  try {
    const userId   = uid(req);
    const page     = parseInt(req.query.page as string) || 1;
    const limit    = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const unreadOnly = req.query.unread === 'true';

    const where: any = { userId };
    if (unreadOnly) where.read = false;

    const [items, total, unreadCount] = await Promise.all([
      (prisma as any).notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      (prisma as any).notification.count({ where }),
      (prisma as any).notification.count({ where: { userId, read: false } }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit), unreadCount });
  } catch (err) { next(err); }
}

// ─── PATCH /notifications/:id/read — mark one as read ────────────────────────

export async function markRead(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;

    const notif = await (prisma as any).notification.findFirst({ where: { id, userId } });
    if (!notif) {
      res.status(404).json({ success: false, message: 'Notification not found' });
      return;
    }

    await (prisma as any).notification.update({
      where: { id },
      data:  { read: true, readAt: new Date() },
    });

    res.json({ success: true });
  } catch (err) { next(err); }
}

// ─── POST /notifications/read-all — mark all as read ─────────────────────────

export async function markAllRead(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);

    const result = await (prisma as any).notification.updateMany({
      where: { userId, read: false },
      data:  { read: true, readAt: new Date() },
    });

    res.json({ success: true, updated: result.count });
  } catch (err) { next(err); }
}

// ─── DELETE /notifications/:id — delete one notification ─────────────────────

export async function deleteNotification(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;

    const notif = await (prisma as any).notification.findFirst({ where: { id, userId } });
    if (!notif) {
      res.status(404).json({ success: false, message: 'Notification not found' });
      return;
    }

    await (prisma as any).notification.delete({ where: { id } });
    res.json({ success: true });
  } catch (err) { next(err); }
}

export const registerPushTokenValidation = [
  body('token').isString().trim().notEmpty(),
  body('platform').isString().trim().isLength({ min: 2, max: 20 }),
];

export async function savePushToken(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await registerPushToken(uid(req), String(req.body.token), String(req.body.platform));
    res.status(201).json({ success: true, data: { id: data.id, active: data.active } });
  } catch (err: any) {
    if (err.message?.includes('Unsupported push token format')) {
      res.status(400).json({ success: false, code: 'INVALID_PUSH_TOKEN', message: err.message });
      return;
    }
    next(err);
  }
}
