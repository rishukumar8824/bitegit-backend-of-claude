import { Request, Response, NextFunction } from 'express';
import {
  getReferralStats as loadReferralStats,
  listReferralHistory,
  listReferrals,
} from '../services/referral.service';

const uid = (req: Request): string => (req as any).user.userId;

// GET /api/v1/referral — list all users I referred
export async function getMyReferrals(req: Request, res: Response, next: NextFunction) {
  try {
    const page  = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const data = await listReferrals(uid(req), page, limit);
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

// GET /api/v1/referral/stats — my referral code + summary
export async function getReferralStats(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await loadReferralStats(uid(req));
    res.json({ success: true, data });
  } catch (err) { next(err); }
}

export async function getReferralCommissionHistory(req: Request, res: Response, next: NextFunction) {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const type = String(req.query.type || 'All');

    const data = await listReferralHistory(uid(req), page, limit, type);
    res.json({ success: true, ...data });
  } catch (err) {
    next(err);
  }
}
