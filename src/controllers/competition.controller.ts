import { NextFunction, Request, Response } from 'express';
import { query, validationResult } from 'express-validator';
import {
  getCompetitionHub,
  joinCompetition,
} from '../services/competition.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export const listCompetitionsValidation = [
  query('sort').optional().isIn(['roi', 'pnl', 'volume']),
];

export async function listCompetitions(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await getCompetitionHub(uid(req), (req.query.sort as any) || 'roi');
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
}

export async function join(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await joinCompetition(uid(req), req.params.competitionId);
    res.json({ success: true, data });
  } catch (error: any) {
    if (['Competition not found', 'Competition has already ended', 'User not found'].some((message) => error.message?.includes(message))) {
      res.status(400).json({ success: false, code: 'COMPETITION_JOIN_ERROR', message: error.message });
      return;
    }
    next(error);
  }
}
