import { NextFunction, Request, Response } from 'express';
import { getClientIp } from '../utils/request';
import { isCaptchaEnforcedFor, verifyCaptchaToken } from '../services/captcha.service';

export function requireCaptcha(action: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!isCaptchaEnforcedFor(action)) {
      next();
      return;
    }

    const token = String(
      req.body?.captchaToken ||
      req.body?.turnstileToken ||
      req.headers['x-captcha-token'] ||
      ''
    ).trim();

    if (!token) {
      res.status(403).json({
        success: false,
        code: 'CAPTCHA_REQUIRED',
        message: 'CAPTCHA verification is required for this action.',
      });
      return;
    }

    const result = await verifyCaptchaToken({
      token,
      action,
      ipAddress: getClientIp(req),
    });

    if (!result.success) {
      res.status(403).json({
        success: false,
        code: 'CAPTCHA_FAILED',
        message: 'CAPTCHA verification failed.',
        reason: result.reason,
      });
      return;
    }

    next();
  };
}
