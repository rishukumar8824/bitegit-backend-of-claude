import { NextFunction, Request, Response } from 'express';
import { getClientIp } from '../utils/request';
import { getBlockedIpByRequestIp } from '../services/risk.service';

export async function blockBlockedIps(req: Request, res: Response, next: NextFunction) {
  try {
    const ipAddress = getClientIp(req);
    const blocked = await getBlockedIpByRequestIp(ipAddress);
    if (!blocked) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      code: 'IP_BLOCKED',
      message: 'Access from this IP address is blocked. Contact support if you think this is a mistake.',
      ipAddress,
    });
  } catch (error) {
    next(error);
  }
}
