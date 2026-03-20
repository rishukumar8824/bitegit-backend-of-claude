import bcrypt from 'bcryptjs';
import speakeasy from 'speakeasy';
import prisma from '../config/database';
import { verifyPhoneOtp } from './sms.service';
import {
  assertOtpVerificationAllowed,
  clearOtpVerificationFailures,
  recordFailedOtpVerification,
  SecurityViolationError,
} from './security.service';

export async function assertStepUpVerified(params: {
  userId: string;
  ipAddress: string;
  action: string;
  currentPassword?: string | null;
  requireCurrentPassword?: boolean;
  twoFaCode?: string | null;
  smsOtp?: string | null;
}) {
  const user = await prisma.user.findUnique({
    where: { id: params.userId },
    select: {
      id: true,
      email: true,
      passwordHash: true,
      phone: true,
      phoneVerified: true,
      totpEnabled: true,
      totpSecret: true,
    },
  });

  if (!user) {
    throw new SecurityViolationError('USER_NOT_FOUND', 'User not found', 404);
  }

  if (params.requireCurrentPassword) {
    const currentPassword = String(params.currentPassword || '').trim();
    if (!currentPassword) {
      throw new SecurityViolationError('CURRENT_PASSWORD_REQUIRED', 'Current password is required for this action.', 403);
    }

    const validPassword = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!validPassword) {
      throw new SecurityViolationError('CURRENT_PASSWORD_INVALID', 'Current password is incorrect.', 403);
    }
  }

  const scope = `step_up_${params.action}`;
  const smsOtp = String(params.smsOtp || '').trim();
  const twoFaCode = String(params.twoFaCode || '').trim();

  if (user.totpEnabled) {
    try {
      await assertOtpVerificationAllowed(scope, user.id, params.ipAddress);
    } catch (error) {
      throw error;
    }

    if (!twoFaCode) {
      throw new SecurityViolationError('STEP_UP_2FA_REQUIRED', 'Two-factor authentication code is required for this action.', 403);
    }

    const valid = speakeasy.totp.verify({
      secret: user.totpSecret!,
      encoding: 'base32',
      token: twoFaCode,
      window: 1,
    });

    if (!valid) {
      await recordFailedOtpVerification(scope, user.id, params.ipAddress);
      throw new SecurityViolationError('STEP_UP_2FA_INVALID', 'Invalid two-factor authentication code.', 401);
    }

    await clearOtpVerificationFailures(scope, user.id, params.ipAddress);
    return user;
  }

  if (user.phoneVerified && user.phone) {
    try {
      await assertOtpVerificationAllowed(scope, user.phone, params.ipAddress);
    } catch (error) {
      throw error;
    }

    if (!smsOtp) {
      throw new SecurityViolationError('STEP_UP_SMS_REQUIRED', 'SMS OTP is required for this action.', 403);
    }

    const validOtp = await verifyPhoneOtp(user.phone, 'sensitive_action', smsOtp);
    if (!validOtp) {
      await recordFailedOtpVerification(scope, user.phone, params.ipAddress);
      throw new SecurityViolationError('STEP_UP_SMS_INVALID', 'Invalid or expired SMS OTP.', 401);
    }

    await clearOtpVerificationFailures(scope, user.phone, params.ipAddress);
    return user;
  }

  throw new SecurityViolationError(
    'STEP_UP_UNAVAILABLE',
    'A verified phone number or Google Authenticator must be configured before performing this action.',
    403
  );
}
