/**
 * OTP Controller
 * ──────────────
 * Phone number verification via SMS OTP.
 * POST /auth/phone/send-otp   → send 6-digit OTP
 * POST /auth/phone/verify-otp → verify + mark phone as verified
 */

import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import prisma from '../config/database';
import { sendPhoneOtp, verifyPhoneOtp } from '../services/sms.service';
import {
  assertOtpVerificationAllowed,
  clearOtpVerificationFailures,
  recordFailedOtpVerification,
  SecurityViolationError,
} from '../services/security.service';
import { getClientIp } from '../utils/request';
import { safeLogAuditEvent } from '../services/audit.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

function securityError(res: Response, err: unknown) {
  if (err instanceof SecurityViolationError) {
    if (err.retryAfter) {
      res.setHeader('Retry-After', String(err.retryAfter));
    }
    res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return true;
  }
  return false;
}

// ─── POST /auth/phone/send-otp ────────────────────────────────────────────────

export const sendOtpValidation = [
  body('phone')
    .isString()
    .trim()
    .matches(/^\+[1-9]\d{6,14}$/)
    .withMessage('Phone must be in E.164 format: +919876543210'),
];

export async function sendOtp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId = uid(req);
    const { phone } = req.body;

    // Check if phone already used by another account
    const existing = await prisma.user.findFirst({
      where: { phone, id: { not: userId } },
    });
    if (existing) {
      res.status(409).json({
        success: false,
        code:    'PHONE_IN_USE',
        message: 'This phone number is already registered to another account',
      });
      return;
    }

    await sendPhoneOtp(phone, 'phone_verify', userId);

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: 'phone_verification_otp_sent',
      status: 'attempt',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: { phone },
    });

    res.json({
      success: true,
      message: `OTP sent to ${phone.slice(0, 4)}****${phone.slice(-3)}`,
      expiresIn: 600, // seconds
    });
  } catch (err: any) {
    if (err.message?.includes('Too many OTP')) {
      res.status(429).json({ success: false, code: 'TOO_MANY_REQUESTS', message: err.message });
    } else { next(err); }
  }
}

// ─── POST /auth/phone/verify-otp ─────────────────────────────────────────────

export const verifyOtpValidation = [
  body('phone')
    .isString()
    .trim()
    .matches(/^\+[1-9]\d{6,14}$/)
    .withMessage('Phone must be in E.164 format'),
  body('code')
    .isString()
    .trim()
    .matches(/^\d{6}$/)
    .withMessage('OTP must be 6 digits'),
];

export async function verifyOtp(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId     = uid(req);
    const { phone, code } = req.body;
    const ip = getClientIp(req);

    try {
      await assertOtpVerificationAllowed('phone_verify_account', phone, ip);
    } catch (err) {
      if (securityError(res, err)) return;
      throw err;
    }

    const valid = await verifyPhoneOtp(phone, 'phone_verify', code);
    if (!valid) {
      await recordFailedOtpVerification('phone_verify_account', phone, ip);
      res.status(400).json({
        success: false,
        code:    'INVALID_OTP',
        message: 'OTP is invalid or has expired',
      });
      return;
    }

    // Mark phone as verified on user account
    await prisma.user.update({
      where: { id: userId },
      data:  { phone, phoneVerified: true },
    });
    await clearOtpVerificationFailures('phone_verify_account', phone, ip);

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: 'phone_verified',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: { phone },
    });

    res.json({
      success: true,
      message: 'Phone number verified successfully',
    });
  } catch (err) { next(err); }
}

// ─── GET /auth/phone/status ───────────────────────────────────────────────────

export async function getPhoneStatus(req: Request, res: Response, next: NextFunction) {
  try {
    const user = await prisma.user.findUnique({
      where:  { id: uid(req) },
      select: { phone: true, phoneVerified: true },
    });
    res.json({
      success: true,
      data: {
        phone:         user?.phone ? `${user.phone.slice(0, 4)}****${user.phone.slice(-3)}` : null,
        phoneVerified: user?.phoneVerified ?? false,
      },
    });
  } catch (err) { next(err); }
}

// ─── POST /auth/withdrawal-otp ────────────────────────────────────────────────
// For high-value withdrawal confirmation via SMS

export const withdrawalOtpValidation = [
  body('code').isString().trim().matches(/^\d{6}$/).withMessage('OTP must be 6 digits'),
];

export async function sendWithdrawalOtp(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const user   = await prisma.user.findUnique({
      where:  { id: userId },
      select: { phone: true, phoneVerified: true },
    });

    if (!user?.phone || !user.phoneVerified) {
      res.status(400).json({
        success: false,
        code:    'PHONE_NOT_VERIFIED',
        message: 'Please verify your phone number first',
      });
      return;
    }

    await sendPhoneOtp(user.phone, 'withdraw', userId);

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'withdrawal_otp_sent',
      status: 'attempt',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: { phone: user.phone },
    });

    res.json({
      success:   true,
      message:   `Withdrawal OTP sent to ${user.phone.slice(0, 4)}****${user.phone.slice(-3)}`,
      expiresIn: 600,
    });
  } catch (err: any) {
    if (err.message?.includes('Too many OTP')) {
      res.status(429).json({ success: false, code: 'TOO_MANY_REQUESTS', message: err.message });
    } else { next(err); }
  }
}

// ─── POST /auth/sensitive/send-otp ───────────────────────────────────────────

export async function sendSensitiveActionOtp(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { phone: true, phoneVerified: true },
    });

    if (!user?.phone || !user.phoneVerified) {
      res.status(400).json({
        success: false,
        code: 'PHONE_NOT_VERIFIED',
        message: 'A verified phone number is required to receive a sensitive-action OTP.',
      });
      return;
    }

    await sendPhoneOtp(user.phone, 'sensitive_action', userId);

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: 'sensitive_action_otp_sent',
      status: 'attempt',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: { phone: user.phone },
    });

    res.json({
      success: true,
      message: `Sensitive action OTP sent to ${user.phone.slice(0, 4)}****${user.phone.slice(-3)}`,
      expiresIn: 600,
    });
  } catch (err: any) {
    if (err.message?.includes('Too many OTP')) {
      res.status(429).json({ success: false, code: 'TOO_MANY_REQUESTS', message: err.message });
    } else { next(err); }
  }
}
