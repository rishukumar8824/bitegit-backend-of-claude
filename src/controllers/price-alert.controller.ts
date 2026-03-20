import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import {
  createPriceAlert,
  deletePriceAlert,
  listPriceAlerts,
  updatePriceAlert,
} from '../services/price-alert.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export const createPriceAlertValidation = [
  body('symbol').isString().trim().isLength({ min: 4, max: 20 }),
  body('direction').isIn(['above', 'below']),
  body('targetPrice').isFloat({ min: 0.0000001 }),
  body('repeat').optional().isBoolean(),
  body('notifPush').optional().isBoolean(),
  body('notifEmail').optional().isBoolean(),
  body('notifSms').optional().isBoolean(),
];

export const updatePriceAlertValidation = [
  body('symbol').optional().isString().trim().isLength({ min: 4, max: 20 }),
  body('direction').optional().isIn(['above', 'below']),
  body('targetPrice').optional().isFloat({ min: 0.0000001 }),
  body('enabled').optional().isBoolean(),
  body('repeat').optional().isBoolean(),
  body('notifPush').optional().isBoolean(),
  body('notifEmail').optional().isBoolean(),
  body('notifSms').optional().isBoolean(),
];

export async function getMyPriceAlerts(req: Request, res: Response, next: NextFunction) {
  try {
    const items = await listPriceAlerts(uid(req));
    res.json({ success: true, items });
  } catch (err) {
    next(err);
  }
}

export async function createMyPriceAlert(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await createPriceAlert(uid(req), {
      symbol: req.body.symbol,
      direction: req.body.direction,
      targetPrice: Number(req.body.targetPrice),
      repeat: req.body.repeat,
      notifPush: req.body.notifPush,
      notifEmail: req.body.notifEmail,
      notifSms: req.body.notifSms,
    });
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function updateMyPriceAlert(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await updatePriceAlert(uid(req), req.params.id, {
      symbol: req.body.symbol,
      direction: req.body.direction,
      targetPrice: req.body.targetPrice === undefined ? undefined : Number(req.body.targetPrice),
      enabled: req.body.enabled,
      repeat: req.body.repeat,
      notifPush: req.body.notifPush,
      notifEmail: req.body.notifEmail,
      notifSms: req.body.notifSms,
    });
    res.json({ success: true, data });
  } catch (err: any) {
    if (err.message === 'PRICE_ALERT_NOT_FOUND') {
      res.status(404).json({ success: false, code: 'PRICE_ALERT_NOT_FOUND', message: 'Price alert not found' });
      return;
    }
    next(err);
  }
}

export async function deleteMyPriceAlert(req: Request, res: Response, next: NextFunction) {
  try {
    await deletePriceAlert(uid(req), req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    if (err.message === 'PRICE_ALERT_NOT_FOUND') {
      res.status(404).json({ success: false, code: 'PRICE_ALERT_NOT_FOUND', message: 'Price alert not found' });
      return;
    }
    next(err);
  }
}
