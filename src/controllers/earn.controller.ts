import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import {
  getEarnProducts,
  getEarnSummary,
  getEarnPositions,
  stakeEarnProduct,
  unstakeEarnPosition,
} from '../services/earn.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export async function listProducts(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getEarnProducts(uid(req));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function summary(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getEarnSummary(uid(req));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function positions(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getEarnPositions(uid(req));
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export const stakeValidation = [
  body('productCode').isString().trim().notEmpty().withMessage('productCode is required'),
  body('amount').isFloat({ min: 0.000001 }).withMessage('amount must be a positive number'),
];

export async function stake(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await stakeEarnProduct(uid(req), req.body.productCode, Number(req.body.amount));
    res.status(201).json({ success: true, message: 'Stake created successfully', data });
  } catch (err: any) {
    if (['Earn product not found', 'Minimum stake', 'Insufficient balance', 'Wallet account not found'].some((message) => err.message?.includes(message))) {
      res.status(400).json({ success: false, code: 'EARN_STAKE_ERROR', message: err.message });
      return;
    }
    next(err);
  }
}

export const unstakeValidation = [
  body('positionId').isString().trim().notEmpty().withMessage('positionId is required'),
];

export async function unstake(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await unstakeEarnPosition(uid(req), req.body.positionId);
    res.json(data);
  } catch (err: any) {
    if (['Earn position not found', 'locked until'].some((message) => err.message?.includes(message))) {
      res.status(400).json({ success: false, code: 'EARN_UNSTAKE_ERROR', message: err.message });
      return;
    }
    next(err);
  }
}
