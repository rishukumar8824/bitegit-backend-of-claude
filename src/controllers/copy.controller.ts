import { NextFunction, Request, Response } from 'express';
import { body, query, validationResult } from 'express-validator';
import {
  followCopyTrader,
  getMyTraderProfile,
  listCopyTraders,
  listMyCopyFollows,
  listMyCopyTrades,
  unfollowCopyTrader,
  upsertMyTraderProfile,
} from '../services/copy.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export const listTradersValidation = [
  query('sort').optional().isIn(['roi', 'aum', 'copiers', 'winRate', 'drawdown']),
];

export async function listTraders(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const data = await listCopyTraders(uid(req), String(req.query.sort || 'roi'));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function myFollows(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await listMyCopyFollows(uid(req));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function myTrades(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await listMyCopyTrades(uid(req));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function myTraderProfile(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getMyTraderProfile(uid(req));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export const upsertTraderProfileValidation = [
  body('displayName').optional().isString().trim().isLength({ min: 3, max: 32 }),
  body('avatarUrl').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
  body('bio').optional({ nullable: true }).isString().trim().isLength({ max: 240 }),
  body('strategy').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
  body('profitSharePct').optional().isFloat({ min: 0, max: 50 }),
  body('minCopyAmount').optional().isFloat({ min: 10 }),
  body('isActive').optional().isBoolean(),
];

export async function upsertTraderProfile(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const data = await upsertMyTraderProfile(uid(req), {
      displayName: req.body.displayName,
      avatarUrl: req.body.avatarUrl,
      bio: req.body.bio,
      strategy: req.body.strategy,
      profitSharePct: req.body.profitSharePct !== undefined ? Number(req.body.profitSharePct) : undefined,
      minCopyAmount: req.body.minCopyAmount !== undefined ? Number(req.body.minCopyAmount) : undefined,
      isActive: req.body.isActive,
    });
    res.json({ success: true, data });
  } catch (error: any) {
    if (error.message?.includes('User not found')) {
      res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: error.message });
      return;
    }
    next(error);
  }
}

export const followTraderValidation = [
  body('traderId').isString().trim().notEmpty(),
  body('mode').optional().isIn(['fixed', 'ratio']),
  body('amount').isFloat({ min: 0.0001 }),
  body('maxPerTrade').optional().isFloat({ min: 0.0001 }),
];

export async function followTrader(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const data = await followCopyTrader(uid(req), {
      traderId: String(req.body.traderId),
      mode: req.body.mode === 'ratio' ? 'ratio' : 'fixed',
      amount: Number(req.body.amount),
      maxPerTrade: req.body.maxPerTrade !== undefined ? Number(req.body.maxPerTrade) : undefined,
    });
    res.json({ success: true, data });
  } catch (error: any) {
    if ([
      'You cannot follow your own trader profile',
      'Trader profile not available',
      'Minimum copy amount is',
    ].some((message) => error.message?.includes(message))) {
      res.status(400).json({ success: false, code: 'COPY_FOLLOW_ERROR', message: error.message });
      return;
    }
    next(error);
  }
}

export const unfollowTraderValidation = [
  body('traderId').isString().trim().notEmpty(),
];

export async function unfollowTrader(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const data = await unfollowCopyTrader(uid(req), String(req.body.traderId));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}
