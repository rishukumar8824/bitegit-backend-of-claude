import { NextFunction, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import {
  listLaunchpadProjects,
  subscribeLaunchpadProject,
} from '../services/launchpad.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export async function listProjects(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await listLaunchpadProjects(uid(req));
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export const subscribeValidation = [
  body('amount').isFloat({ min: 0.0001 }).withMessage('amount must be a positive number'),
];

export async function subscribe(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await subscribeLaunchpadProject(
      uid(req),
      req.params.projectId,
      Number(req.body.amount),
    );
    res.status(201).json({ success: true, data });
  } catch (error: any) {
    if ([
      'Launchpad project not found',
      'Project is not accepting subscriptions right now',
      'Minimum subscription is',
      'Maximum subscription is',
      'KYC level',
      'VIP',
      'Hold at least',
      'USDT wallet not found',
      'Insufficient balance',
      'Per-user cap is',
      'Project hard cap reached',
      'Amount must be a positive number',
    ].some((message) => error.message?.includes(message))) {
      res.status(400).json({ success: false, code: 'LAUNCHPAD_SUBSCRIBE_ERROR', message: error.message });
      return;
    }
    next(error);
  }
}
