import { NextFunction, Request, Response } from 'express';
import { getVipSummary } from '../services/vip.service';

const uid = (req: Request): string => (req as any).user.userId;

export async function summary(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getVipSummary(uid(req));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
