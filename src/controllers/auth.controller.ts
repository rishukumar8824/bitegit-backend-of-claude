import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import speakeasy from 'speakeasy';
import qrcode from 'qrcode';
import prisma from '../config/database';
import redis from '../config/redis';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../utils/jwt';
import {
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendLoginAlertEmail,
  sendPasswordChangedEmail,
  isSmtpConfigured,
} from '../services/email.service';
import { safeLogAuditEvent } from '../services/audit.service';
import { sendPhoneOtp, verifyPhoneOtp } from '../services/sms.service';
import {
  assertLoginAllowed,
  assertOtpVerificationAllowed,
  clearLoginFailures,
  clearOtpVerificationFailures,
  describeLoginRisk,
  evaluateLoginRisk,
  recordFailedLogin,
  recordFailedOtpVerification,
  SecurityViolationError,
} from '../services/security.service';
import { createNotification } from '../services/notification.service';
import { getClientCountry, getClientIp, getUserAgent } from '../utils/request';
import { createSecurityEvent } from '../services/risk.service';
import { getAdminIpAccessDecision, isAdminTwoFaStrictlyRequired } from '../services/admin-access.service';
import { sendOpsSecurityAlert } from '../services/ops-alert.service';
import { assertStepUpVerified } from '../services/step-up.service';

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

const PHONE_REGEX = /^\+[1-9]\d{6,14}$/;

function normalizePhone(phone: string) {
  return phone.trim().replace(/[\s()-]/g, '');
}

function isValidPhone(phone: string) {
  return PHONE_REGEX.test(phone);
}

function generateOtp() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function buildAuthUser(user: {
  id: string;
  email: string;
  emailVerified: boolean;
  phone: string | null;
  phoneVerified: boolean;
  kycLevel: number;
  vipLevel: number;
  role: string;
  totpEnabled: boolean;
  antiPhishing: string | null;
  referralCode: string | null;
}) {
  return {
    id: user.id,
    userId: user.id,
    email: user.email,
    emailVerified: user.emailVerified,
    phone: user.phone,
    phoneVerified: user.phoneVerified,
    kycLevel: user.kycLevel,
    vipLevel: user.vipLevel,
    vip: user.vipLevel,
    role: user.role,
    totpEnabled: user.totpEnabled,
    antiPhishing: user.antiPhishing,
    referralCode: user.referralCode,
  };
}

async function createEmailVerificationOtp(userId: string) {
  const otp = generateOtp();
  await redis.setex(`email_verify:${otp}`, 900, userId);
  return otp;
}

function maskPhone(phone: string) {
  return phone.length >= 7 ? `${phone.slice(0, 4)}****${phone.slice(-3)}` : phone;
}

function securityError(res: Response, err: unknown) {
  if (err instanceof SecurityViolationError) {
    if (err.retryAfter) {
      res.setHeader('Retry-After', String(err.retryAfter));
    }
    return res.status(err.status).json({ success: false, code: err.code, message: err.message });
  }
  return null;
}

async function auditAuthEvent(
  req: Request,
  action: string,
  status: 'success' | 'failure' | 'attempt',
  metadata: unknown,
  targetUserId?: string | null,
  entityType: string = 'user',
  entityId?: string | null,
) {
  await safeLogAuditEvent({
    req,
    category: 'auth',
    action,
    status,
    targetUserId: targetUserId ?? null,
    entityType,
    entityId: entityId ?? targetUserId ?? null,
    metadata,
  });
}

// ─── Register ────────────────────────────────────────────────────────────────
export const register = async (req: Request, res: Response) => {
  try {
    const { password, referralCode } = req.body;
    const email = normalizeEmail(String(req.body.email || ''));
    const phone = req.body.phone ? normalizePhone(String(req.body.phone)) : undefined;
    const verificationMethod = req.body.verificationMethod === 'phone' ? 'phone' : 'email';

    if (!email || !password) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Email and password are required' });
    }
    if (verificationMethod === 'phone' && !phone) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Phone number is required for SMS verification' });
    }
    if (phone && !isValidPhone(phone)) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Phone must be in E.164 format, for example +919876543210' });
    }

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ success: false, code: 'EMAIL_EXISTS', message: 'Email already registered' });
    }
    if (phone) {
      const existingPhone = await prisma.user.findFirst({ where: { phone } });
      if (existingPhone) {
        return res.status(409).json({ success: false, code: 'PHONE_IN_USE', message: 'Phone number already registered' });
      }
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const myReferralCode = Math.random().toString(36).substring(2, 12).toUpperCase();

    let referredById: string | undefined;
    if (referralCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode } });
      if (referrer) referredById = referrer.id;
    }

    // Auto-verify if SMTP not configured (dev mode)
    const smtpConfigured = isSmtpConfigured();

    const user = await prisma.user.create({
      data: {
        email,
        phone,
        passwordHash,
        referralCode: myReferralCode,
        referredById,
        emailVerified: verificationMethod === 'phone' ? false : !smtpConfigured,
      },
    });

    if (verificationMethod === 'phone' && phone) {
      try {
        await sendPhoneOtp(phone, 'phone_verify', user.id);
      } catch (err: any) {
        await prisma.user.delete({ where: { id: user.id } });
        await auditAuthEvent(req, 'register', 'failure', {
          email,
          phone,
          verificationMethod,
          reason: 'sms_delivery_failed',
          error: err.message || 'Could not send SMS verification code',
        }, null, 'registration', user.id);
        return res.status(502).json({
          success: false,
          code: 'SMS_DELIVERY_FAILED',
          message: err.message || 'Could not send SMS verification code',
        });
      }

      if (smtpConfigured) {
        const emailOtp = await createEmailVerificationOtp(user.id);
        sendVerificationEmail(email, emailOtp).catch(() => {});
      }

      await auditAuthEvent(req, 'register', 'success', {
        email,
        phone,
        verificationMethod,
        emailVerified: user.emailVerified,
        phoneVerified: false,
        referralApplied: Boolean(referredById),
      }, user.id);

      return res.status(201).json({
        success: true,
        userId: user.id,
        email: user.email,
        phone: maskPhone(phone),
        emailVerified: user.emailVerified,
        phoneVerified: false,
        status: 'phone_verification_required',
        message: `Verification code sent to ${maskPhone(phone)}`,
      });
    }

    const otp = await createEmailVerificationOtp(user.id);
    const delivered = await sendVerificationEmail(email, otp);

    if (smtpConfigured && !delivered) {
      await redis.del(`email_verify:${otp}`);
      await prisma.user.delete({ where: { id: user.id } });
      await auditAuthEvent(req, 'register', 'failure', {
        email,
        verificationMethod,
        reason: 'email_delivery_failed',
      }, null, 'registration', user.id);
      return res.status(502).json({
        success: false,
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Could not send verification email. Please check SMTP settings and try again.',
      });
    }
    console.log(`📧 Email OTP for ${email}: ${otp} ${smtpConfigured ? '(sent via email)' : '(DEV MODE - auto verified)'}`);

    await auditAuthEvent(req, 'register', 'success', {
      email,
      phone,
      verificationMethod,
      emailVerified: user.emailVerified,
      phoneVerified: false,
      referralApplied: Boolean(referredById),
    }, user.id);

    return res.status(201).json({
      success: true,
      userId: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      status: smtpConfigured ? 'email_verification_required' : 'verified',
      message: smtpConfigured ? 'Verification email sent' : 'Account created in dev mode',
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Registration failed' });
  }
};

// ─── Verify Email ─────────────────────────────────────────────────────────────
export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const ip = getClientIp(req);
    try {
      await assertOtpVerificationAllowed('email_verify', ip, ip);
    } catch (err) {
      return securityError(res, err);
    }

    const { token, otp } = req.body;
    const code = otp || token; // support both field names
    const userId = await redis.get(`email_verify:${code}`);
    if (!userId) {
      await recordFailedOtpVerification('email_verify', ip, ip);
      return res.status(400).json({ success: false, code: 'INVALID_TOKEN', message: 'Invalid or expired token' });
    }

    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    await redis.del(`email_verify:${code}`);
    await clearOtpVerificationFailures('email_verify', ip, ip);
    await auditAuthEvent(req, 'email_verified', 'success', { codeLength: String(code).length }, userId);

    return res.json({ success: true, message: 'Email verified successfully', userId });
  } catch (err) {
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Verification failed' });
  }
};

// ─── Resend Verification Email ───────────────────────────────────────────────
export const resendVerificationEmail = async (req: Request, res: Response) => {
  try {
    const email = normalizeEmail(String(req.body.email || ''));

    if (!email) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Email is required' });
    }

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, emailVerified: true },
    });

    if (!user || user.emailVerified) {
      return res.json({
        success: true,
        message: 'If this email is registered and unverified, a new verification code has been sent.',
      });
    }

    const rateLimitKey = `email_verify_rl:${user.id}`;
    const resendCount = await redis.incr(rateLimitKey);
    if (resendCount === 1) {
      await redis.expire(rateLimitKey, 3600);
    }
    if (resendCount > 3) {
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMITED',
        message: 'Too many verification requests. Try again in 1 hour.',
      });
    }

    const otp = await createEmailVerificationOtp(user.id);
    const delivered = await sendVerificationEmail(user.email, otp);

    if (isSmtpConfigured() && !delivered) {
      await redis.del(`email_verify:${otp}`);
      return res.status(502).json({
        success: false,
        code: 'EMAIL_DELIVERY_FAILED',
        message: 'Could not send verification email. Please check SMTP settings and try again.',
      });
    }

    return res.json({
      success: true,
      message: 'If this email is registered and unverified, a new verification code has been sent.',
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Could not resend verification email' });
  }
};

// ─── Login ────────────────────────────────────────────────────────────────────
export const login = async (req: Request, res: Response) => {
  try {
    const email = req.body.email ? normalizeEmail(String(req.body.email)) : '';
    const phone = req.body.phone ? normalizePhone(String(req.body.phone)) : '';
    const { password, deviceFingerprint } = req.body;
    const twoFaCode = req.body.twoFaCode || req.body.token;
    const smsOtp = req.body.smsOtp || req.body.otp;
    const ip = getClientIp(req);
    const country = getClientCountry(req);
    const identifier = email || phone;

    if (!identifier || !password) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Email or phone and password are required' });
    }
    if (phone && !isValidPhone(phone)) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Phone must be in E.164 format, for example +919876543210' });
    }

    try {
      await assertLoginAllowed(identifier, ip);
    } catch (err) {
      return securityError(res, err);
    }

    const user = email
      ? await prisma.user.findUnique({ where: { email } })
      : await prisma.user.findFirst({ where: { phone } });
    if (!user) {
      await recordFailedLogin(identifier, ip);
      await auditAuthEvent(req, 'login', 'failure', {
        identifier,
        reason: 'user_not_found',
        via: email ? 'email' : 'phone',
      });
      return res.status(401).json({ success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    try {
      await assertLoginAllowed(identifier, ip, user.id);
    } catch (err) {
      return securityError(res, err);
    }

    if (user.status !== 'active') {
      await auditAuthEvent(req, 'login', 'failure', {
        identifier,
        reason: 'account_inactive',
        status: user.status,
        suspendedUntil: user.suspendedUntil,
      }, user.id);
      return res.status(403).json({
        success: false,
        code: user.status === 'suspended' ? 'ACCOUNT_SUSPENDED' : 'ACCOUNT_BLOCKED',
        message: user.status === 'suspended'
          ? `Account suspended until ${user.suspendedUntil}`
          : 'This account cannot log in at the moment',
      });
    }

    const validPassword = await bcrypt.compare(password, user.passwordHash);
    if (!validPassword) {
      await recordFailedLogin(identifier, ip, user.id);
      await prisma.loginHistory.create({
        data: {
          userId: user.id,
          ipAddress: ip,
          location: country,
          success: false,
          failureReason: 'wrong_password',
        },
      });
      await auditAuthEvent(req, 'login', 'failure', {
        identifier,
        reason: 'wrong_password',
        via: email ? 'email' : 'phone',
      }, user.id);
      return res.status(401).json({ success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    const isAdminRole = user.role === 'admin' || user.role === 'superadmin';
    if (isAdminRole) {
      if (isAdminTwoFaStrictlyRequired() && !user.totpEnabled) {
        await createSecurityEvent({
          userId: user.id,
          type: 'admin_2fa_setup_required',
          severity: 'critical',
          riskScore: 95,
          title: 'Admin blocked due to missing 2FA',
          reason: 'Admin login attempted without Google Authenticator enabled',
          ipAddress: ip,
          entityType: 'admin_login',
          entityId: user.id,
          metadata: {
            identifier,
            role: user.role,
          },
        }).catch(() => {});

        sendOpsSecurityAlert({
          title: 'Admin login blocked: missing 2FA',
          body: `Admin account ${user.email} attempted to sign in without Google Authenticator enabled.`,
          severity: 'critical',
          metadata: {
            ip,
            role: user.role,
            identifier,
          },
        }).catch(() => {});

        await auditAuthEvent(req, 'admin_login_blocked', 'failure', {
          identifier,
          reason: 'admin_missing_2fa',
          role: user.role,
        }, user.id);

        return res.status(403).json({
          success: false,
          code: 'ADMIN_2FA_SETUP_REQUIRED',
          message: 'Admin access requires Google Authenticator to be enabled on this account.',
        });
      }

      const adminIpDecision = await getAdminIpAccessDecision(ip);
      if (!adminIpDecision.allowed) {
        await createSecurityEvent({
          userId: user.id,
          type: 'admin_ip_not_allowed',
          severity: 'critical',
          riskScore: 90,
          title: 'Admin login blocked by IP allowlist',
          reason: 'Admin login attempted from an IP outside the allowlist',
          ipAddress: ip,
          entityType: 'admin_login',
          entityId: user.id,
          metadata: {
            identifier,
            role: user.role,
          },
        }).catch(() => {});

        sendOpsSecurityAlert({
          title: 'Admin login blocked by IP allowlist',
          body: `Admin account ${user.email} attempted to sign in from a non-allowlisted IP.`,
          severity: 'critical',
          metadata: {
            ip,
            role: user.role,
            identifier,
          },
        }).catch(() => {});

        await auditAuthEvent(req, 'admin_login_blocked', 'failure', {
          identifier,
          reason: 'admin_ip_not_allowed',
          role: user.role,
          ip,
        }, user.id);

        return res.status(403).json({
          success: false,
          code: 'ADMIN_IP_NOT_ALLOWED',
          message: 'This IP address is not allowed to access the admin panel.',
        });
      }
    }

    if (!(user.emailVerified || user.phoneVerified)) {
      await auditAuthEvent(req, 'login', 'failure', {
        identifier,
        reason: 'account_not_verified',
        emailVerified: user.emailVerified,
        phoneVerified: user.phoneVerified,
      }, user.id);
      return res.status(403).json({
        success: false,
        code: 'ACCOUNT_NOT_VERIFIED',
        message: 'Please verify your email or phone before logging in',
      });
    }

    if (phone) {
      if (!user.phoneVerified || !user.phone) {
        await auditAuthEvent(req, 'login', 'failure', {
          identifier,
          reason: 'phone_not_verified',
        }, user.id);
        return res.status(403).json({
          success: false,
          code: 'PHONE_NOT_VERIFIED',
          message: 'Phone login is only available for verified phone numbers',
        });
      }

      if (!smsOtp) {
        try {
          await sendPhoneOtp(user.phone, 'login', user.id);
        } catch (err: any) {
          await auditAuthEvent(req, 'login_sms_challenge', 'failure', {
            identifier,
            reason: 'sms_delivery_failed',
            error: err.message || 'Could not send SMS login code',
          }, user.id);
          return res.status(err.message?.includes('Too many OTP') ? 429 : 502).json({
            success: false,
            code: err.message?.includes('Too many OTP') ? 'TOO_MANY_REQUESTS' : 'SMS_DELIVERY_FAILED',
            message: err.message || 'Could not send SMS login code',
          });
        }
        await auditAuthEvent(req, 'login_sms_challenge', 'attempt', {
          identifier,
          phone: user.phone,
        }, user.id);
        return res.status(403).json({
          success: false,
          code: 'SMS_OTP_REQUIRED',
          message: `SMS OTP sent to ${maskPhone(user.phone)}`,
        });
      }

      const validSmsOtp = await verifyPhoneOtp(user.phone, 'login', smsOtp);
      if (!validSmsOtp) {
        await recordFailedLogin(identifier, ip, user.id);
        await auditAuthEvent(req, 'login', 'failure', {
          identifier,
          reason: 'invalid_sms_otp',
        }, user.id);
        return res.status(401).json({
          success: false,
          code: 'INVALID_SMS_OTP',
          message: 'Invalid SMS OTP',
        });
      }
    }

    // 2FA check
    if (user.totpEnabled) {
      if (!twoFaCode) {
        await auditAuthEvent(req, 'login_2fa_challenge', 'attempt', {
          identifier,
        }, user.id);
        return res.status(403).json({ success: false, code: '2FA_REQUIRED', message: '2FA code required' });
      }
      const valid = speakeasy.totp.verify({
        secret: user.totpSecret!,
        encoding: 'base32',
        token: twoFaCode,
        window: 1,
      });
      if (!valid) {
        await recordFailedLogin(identifier, ip, user.id);
        await auditAuthEvent(req, 'login', 'failure', {
          identifier,
          reason: 'invalid_2fa',
        }, user.id);
        return res.status(401).json({ success: false, code: 'INVALID_2FA', message: 'Invalid 2FA code' });
      }
    }

    await clearLoginFailures(identifier, ip, user.id);
    const loginRisk = await evaluateLoginRisk({
      userId: user.id,
      ip,
      deviceFingerprint: deviceFingerprint || undefined,
      role: user.role,
      totpEnabled: user.totpEnabled,
    });

    // Handle device
    let device = null;
    if (deviceFingerprint) {
      device = await prisma.device.upsert({
        where: { userId_fingerprint: { userId: user.id, fingerprint: deviceFingerprint } },
        update: { lastSeen: new Date(), ipAddress: ip },
        create: { userId: user.id, fingerprint: deviceFingerprint, ipAddress: ip },
      });
    }

    // Create session
    const accessToken = generateAccessToken(user.id, user.email);
    const refreshToken = generateRefreshToken(user.id);

    await prisma.session.create({
      data: {
        userId: user.id,
        refreshToken,
        deviceId: device?.id,
        ipAddress: ip,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      },
    });

    // Log login
    await prisma.loginHistory.create({
      data: { userId: user.id, ipAddress: ip, deviceId: device?.id, location: country, success: true },
    });

    // Login alert email (fire and forget)
    const ua = getUserAgent(req);
    sendLoginAlertEmail(user.email, ip, ua, new Date().toUTCString()).catch(() => {});

    if (loginRisk.suspicious) {
      await createNotification({
        userId: user.id,
        type: 'security_login',
        title: user.role === 'admin' || user.role === 'superadmin' ? 'Admin Login Warning' : 'New Login Detected',
        message: `We noticed a login with ${describeLoginRisk(loginRisk.flags, ip)}.`,
        data: {
          ip,
          userAgent: ua,
          flags: loginRisk.flags,
        },
      }).catch(() => {});

      await createSecurityEvent({
        userId: user.id,
        type: 'suspicious_login',
        severity: (user.role === 'admin' || user.role === 'superadmin') ? 'high' : 'medium',
        riskScore: loginRisk.flags.length * 20,
        title: 'Suspicious login detected',
        reason: describeLoginRisk(loginRisk.flags, ip),
        ipAddress: ip,
        entityType: 'login',
        entityId: user.id,
        metadata: {
          flags: loginRisk.flags,
          userAgent: ua,
          role: user.role,
          deviceFingerprint: deviceFingerprint || null,
        },
      }).catch(() => {});
    }

    await auditAuthEvent(req, 'login', 'success', {
      identifier,
      via: email ? 'email' : 'phone',
      suspiciousLogin: loginRisk.suspicious,
      riskFlags: loginRisk.flags,
      deviceFingerprint: deviceFingerprint || null,
      deviceId: device?.id ?? null,
      totpEnabled: user.totpEnabled,
    }, user.id);

    return res.json({
      success: true,
      accessToken,
      refreshToken,
      expiresIn: 900,
      user: buildAuthUser(user),
      security: {
        suspiciousLogin: loginRisk.suspicious,
        riskFlags: loginRisk.flags,
        adminTwoFaRecommended: (user.role === 'admin' || user.role === 'superadmin') && !user.totpEnabled,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Login failed' });
  }
};

// ─── Authenticated User ──────────────────────────────────────────────────────
export const getMe = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        phone: true,
        phoneVerified: true,
        kycLevel: true,
        vipLevel: true,
        role: true,
        totpEnabled: true,
        antiPhishing: true,
        referralCode: true,
      },
    });

    if (!user) {
      return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'User not found' });
    }

    return res.json({ success: true, user: buildAuthUser(user) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Could not load profile' });
  }
};

// ─── Refresh Token ────────────────────────────────────────────────────────────
export const refreshToken = async (req: Request, res: Response) => {
  try {
    const { refreshToken: token } = req.body;
    if (!token) return res.status(400).json({ success: false, message: 'Refresh token required' });

    const payload = verifyRefreshToken(token);
    const session = await prisma.session.findFirst({
      where: { refreshToken: token, revoked: false, expiresAt: { gt: new Date() } },
    });

    if (!session) return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Invalid refresh token' });

    const user = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user) return res.status(401).json({ success: false, message: 'User not found' });

    const newAccessToken = generateAccessToken(user.id, user.email);

    return res.json({ success: true, accessToken: newAccessToken, expiresIn: 900 });
  } catch {
    return res.status(401).json({ success: false, code: 'INVALID_TOKEN', message: 'Invalid refresh token' });
  }
};

// ─── Logout ───────────────────────────────────────────────────────────────────
export const logout = async (req: Request, res: Response) => {
  try {
    const { refreshToken: token, allDevices } = req.body;
    const userId = (req as any).user?.userId;

    if (allDevices && userId) {
      const count = await prisma.session.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
      await auditAuthEvent(req, 'logout', 'success', { allDevices: true, sessionsRevoked: count.count }, userId, 'session');
      return res.json({ success: true, message: 'Logged out from all devices', sessionsRevoked: count.count });
    }

    if (token) {
      await prisma.session.updateMany({ where: { refreshToken: token }, data: { revoked: true } });
    }

    await auditAuthEvent(req, 'logout', 'success', {
      allDevices: false,
      tokenScoped: Boolean(token),
    }, userId, 'session');

    return res.json({ success: true, message: 'Logged out successfully', sessionsRevoked: 1 });
  } catch {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
};

// ─── 2FA Setup ────────────────────────────────────────────────────────────────
export const setup2FA = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });

    const secret = speakeasy.generateSecret({ name: `BITEGIT:${user.email}`, issuer: 'BITEGIT' });
    await redis.setex(`totp_setup:${userId}`, 600, secret.base32);

    const qrUri = await qrcode.toDataURL(secret.otpauth_url!);

    await auditAuthEvent(req, '2fa_setup_started', 'success', {}, userId);

    return res.json({ success: true, secret: secret.base32, qrUri, backupCodes: [] });
  } catch {
    return res.status(500).json({ success: false, message: '2FA setup failed' });
  }
};

// ─── 2FA Enable ───────────────────────────────────────────────────────────────
export const enable2FA = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const twoFaCode = req.body.twoFaCode || req.body.token;

    const secret = await redis.get(`totp_setup:${userId}`);
    if (!secret) return res.status(400).json({ success: false, message: '2FA setup session expired. Start over.' });

    const valid = speakeasy.totp.verify({ secret, encoding: 'base32', token: twoFaCode, window: 1 });
    if (!valid) {
      await auditAuthEvent(req, '2fa_enabled', 'failure', { reason: 'invalid_code' }, userId);
      return res.status(400).json({ success: false, message: 'Invalid 2FA code' });
    }

    const user = await prisma.user.update({
      where: { id: userId },
      data: { totpSecret: secret, totpEnabled: true },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        phone: true,
        phoneVerified: true,
        kycLevel: true,
        vipLevel: true,
        role: true,
        totpEnabled: true,
        antiPhishing: true,
        referralCode: true,
      },
    });
    await redis.del(`totp_setup:${userId}`);

    await auditAuthEvent(req, '2fa_enabled', 'success', {}, userId);

    return res.json({ success: true, message: '2FA enabled successfully', user: buildAuthUser(user) });
  } catch {
    return res.status(500).json({ success: false, message: '2FA enable failed' });
  }
};

// ─── Change Password ──────────────────────────────────────────────────────────
export const changePassword = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const { currentPassword, newPassword } = req.body;
    const ip = getClientIp(req);

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Current password and new password are required' });
    }

    if (String(newPassword).length < 8) {
      return res.status(400).json({ success: false, code: 'WEAK_PASSWORD', message: 'New password must be at least 8 characters long' });
    }

    try {
      const user = await assertStepUpVerified({
        userId,
        ipAddress: ip,
        action: 'change_password',
        currentPassword: String(currentPassword),
        requireCurrentPassword: true,
        twoFaCode: req.body.twoFaCode || req.body.token,
        smsOtp: req.body.smsOtp || req.body.otp,
      });

      const passwordHash = await bcrypt.hash(String(newPassword), 12);
      await prisma.$transaction([
        prisma.user.update({
          where: { id: userId },
          data: { passwordHash },
        }),
        prisma.session.updateMany({
          where: { userId, revoked: false },
          data: { revoked: true },
        }),
      ]);

      await createNotification({
        userId,
        type: 'system',
        title: 'Password Changed',
        message: 'Your account password was changed successfully. All active sessions have been signed out.',
        data: { ip },
      }).catch(() => {});

      sendPasswordChangedEmail(user.email, new Date().toUTCString(), ip).catch(() => {});

      await auditAuthEvent(req, 'password_changed', 'success', {
        ip,
        stepUp: user.totpEnabled ? 'totp' : user.phoneVerified ? 'sms' : 'password_only',
      }, userId);

      return res.json({ success: true, message: 'Password changed successfully. Please log in again.' });
    } catch (err) {
      const handled = securityError(res, err);
      if (handled) return handled;
      throw err;
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Password change failed' });
  }
};

// ─── Forgot Password ──────────────────────────────────────────────────────────
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const email = normalizeEmail(String(req.body.email || ''));
    const user = await prisma.user.findUnique({ where: { email } });

    if (user) {
      // Rate limit: max 3 reset requests per hour
      const rlKey = `pwd_reset_rl:${user.id}`;
      const count = await redis.incr(rlKey);
      if (count === 1) await redis.expire(rlKey, 3600);
      if (count > 3) {
        return res.status(429).json({ success: false, message: 'Too many reset requests. Try again in 1 hour.' });
      }

      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      await redis.setex(`pwd_reset:${otp}`, 600, user.id); // 10 min expiry
      sendPasswordResetEmail(email, otp).catch(() => {});
      console.log(`🔑 Password reset OTP for ${email}: ${otp}`);
      await auditAuthEvent(req, 'password_reset_requested', 'success', { email }, user.id);
    }

    // Always return success (don't reveal if email exists)
    return res.json({ success: true, message: 'If this email is registered, a reset code has been sent.' });
  } catch {
    return res.status(500).json({ success: false, message: 'Request failed' });
  }
};

// ─── Phone Registration Verification ─────────────────────────────────────────
export const verifyRegistrationPhoneOtp = async (req: Request, res: Response) => {
  try {
    const ip = getClientIp(req);
    const email = normalizeEmail(String(req.body.email || ''));
    const phone = normalizePhone(String(req.body.phone || ''));
    const code = String(req.body.code || '');

    if (!email || !phone || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Email, phone, and 6-digit code are required' });
    }
    if (!isValidPhone(phone)) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Phone must be in E.164 format, for example +919876543210' });
    }

    try {
      await assertOtpVerificationAllowed('phone_verify_register', phone, ip);
    } catch (err) {
      return securityError(res, err);
    }

    const user = await prisma.user.findFirst({
      where: { email, phone },
      select: { id: true, phoneVerified: true },
    });
    if (!user) {
      return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'Registration not found for this email and phone number' });
    }
    if (user.phoneVerified) {
      return res.json({ success: true, message: 'Phone number already verified', userId: user.id });
    }

    const valid = await verifyPhoneOtp(phone, 'phone_verify', code);
    if (!valid) {
      await recordFailedOtpVerification('phone_verify_register', phone, ip);
      return res.status(400).json({ success: false, code: 'INVALID_OTP', message: 'OTP is invalid or has expired' });
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { phoneVerified: true },
    });
    await clearOtpVerificationFailures('phone_verify_register', phone, ip);
    await auditAuthEvent(req, 'phone_verified', 'success', { phone }, user.id);

    return res.json({ success: true, message: 'Phone verified successfully', userId: user.id });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Phone verification failed' });
  }
};

// ─── Resend Registration Phone OTP ───────────────────────────────────────────
export const resendRegistrationPhoneOtp = async (req: Request, res: Response) => {
  try {
    const email = normalizeEmail(String(req.body.email || ''));
    const phone = normalizePhone(String(req.body.phone || ''));

    if (!email || !phone) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Email and phone are required' });
    }
    if (!isValidPhone(phone)) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Phone must be in E.164 format, for example +919876543210' });
    }

    const user = await prisma.user.findFirst({
      where: { email, phone },
      select: { id: true, phoneVerified: true },
    });
    if (!user || user.phoneVerified) {
      return res.json({
        success: true,
        message: 'If a matching unverified registration exists, a new SMS code has been sent.',
      });
    }

    await sendPhoneOtp(phone, 'phone_verify', user.id);
    await auditAuthEvent(req, 'phone_verification_resent', 'success', { phone }, user.id);

    return res.json({
      success: true,
      message: `Verification code sent to ${maskPhone(phone)}`,
    });
  } catch (err: any) {
    console.error(err);
    return res.status(err.message?.includes('Too many OTP') ? 429 : 500).json({
      success: false,
      code: err.message?.includes('Too many OTP') ? 'TOO_MANY_REQUESTS' : 'INTERNAL_ERROR',
      message: err.message || 'Could not resend SMS verification code',
    });
  }
};

// ─── Dev OTP Lookup (non-production only) ─────────────────────────────────────
export const devGetOtp = async (req: Request, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(404).json({ success: false, message: 'Not found' });
  }
  try {
    const { email } = req.params;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email required' });
    }

    // Fast lookup: email service stores OTPs under dev_otp:<type>:<email> keys
    const [verifyOtp, resetOtp] = await Promise.all([
      redis.get(`dev_otp:verify:${email}`),
      redis.get(`dev_otp:reset:${email}`),
    ]);

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, phone: true },
    });

    const [phoneVerifyOtp, phoneLoginOtp] = user?.phone
      ? await Promise.all([
          prisma.otpRecord.findFirst({
            where: { target: user.phone, type: 'phone_verify', used: false, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: 'desc' },
            select: { code: true },
          }),
          prisma.otpRecord.findFirst({
            where: { target: user.phone, type: 'login', used: false, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: 'desc' },
            select: { code: true },
          }),
        ])
      : [null, null];

    // Fallback: scan the primary OTP keys for completeness (e.g. OTPs from before this feature)
    let fallbackVerify: string | null = null;
    let fallbackReset: string | null = null;
    if (!verifyOtp || !resetOtp) {
      if (user) {
        const [verifyKeys, resetKeys] = await Promise.all([
          redis.keys('email_verify:*'),
          redis.keys('pwd_reset:*'),
        ]);
        for (const key of verifyKeys) {
          const uid = await redis.get(key);
          if (uid === user.id) { fallbackVerify = key.replace('email_verify:', ''); break; }
        }
        for (const key of resetKeys) {
          const uid = await redis.get(key);
          if (uid === user.id) { fallbackReset = key.replace('pwd_reset:', ''); break; }
        }
      }
    }

    return res.json({
      success: true,
      warning: 'DEV ONLY — never expose in production',
      email,
      phone: user?.phone ?? null,
      emailVerifyOtp: verifyOtp ?? fallbackVerify,
      passwordResetOtp: resetOtp ?? fallbackReset,
      phoneVerifyOtp: phoneVerifyOtp?.code ?? null,
      phoneLoginOtp: phoneLoginOtp?.code ?? null,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Lookup failed' });
  }
};

// ─── Reset Password ───────────────────────────────────────────────────────────
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const ip = getClientIp(req);
    try {
      await assertOtpVerificationAllowed('password_reset', ip, ip);
    } catch (err) {
      return securityError(res, err);
    }

    const { otp, token, newPassword } = req.body;
    const code = otp || token;
    if (!code || !newPassword) {
      return res.status(400).json({ success: false, message: 'OTP and new password required' });
    }

    const userId = await redis.get(`pwd_reset:${code}`);
    if (!userId) {
      await recordFailedOtpVerification('password_reset', ip, ip);
      return res.status(400).json({ success: false, message: 'Invalid or expired reset code' });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    // Revoke all existing sessions (force re-login everywhere)
    await prisma.session.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
    await redis.del(`pwd_reset:${code}`);
    await clearOtpVerificationFailures('password_reset', ip, ip);
    await auditAuthEvent(req, 'password_reset_completed', 'success', {}, userId);

    return res.json({ success: true, message: 'Password reset successfully. Please login again.' });
  } catch {
    return res.status(500).json({ success: false, message: 'Reset failed' });
  }
};

// ─── Disable 2FA ──────────────────────────────────────────────────────────────
export const disable2FA = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const { twoFaCode } = req.body;

    if (!twoFaCode) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: '2FA code is required to disable 2FA' });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { totpEnabled: true, totpSecret: true },
    });

    if (!user?.totpEnabled || !user.totpSecret) {
      return res.status(400).json({ success: false, code: 'TWO_FA_NOT_ENABLED', message: '2FA is not currently enabled' });
    }

    const verified = speakeasy.totp.verify({
      secret: user.totpSecret,
      encoding: 'base32',
      token: String(twoFaCode),
      window: 1,
    });

    if (!verified) {
      return res.status(401).json({ success: false, code: 'INVALID_2FA_CODE', message: 'Invalid 2FA code' });
    }

    await prisma.user.update({
      where: { id: userId },
      data: { totpEnabled: false, totpSecret: null, backupCodes: [] },
    });

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: '2fa_disabled',
      status: 'success',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: { ip: getClientIp(req) },
    });

    return res.json({ success: true, message: '2FA has been disabled. We recommend enabling it again for account security.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to disable 2FA' });
  }
};

// ─── Set Anti-Phishing Code ───────────────────────────────────────────────────
export const setAntiPhishing = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const { phrase } = req.body;

    if (!phrase || typeof phrase !== 'string') {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Anti-phishing phrase is required' });
    }
    const cleaned = phrase.trim().replace(/[^A-Za-z0-9]/g, '');
    if (!cleaned || cleaned.length < 4 || cleaned.length > 20) {
      return res.status(400).json({ success: false, code: 'VALIDATION_ERROR', message: 'Anti-phishing code must be 4–20 alphanumeric characters' });
    }

    await prisma.user.update({
      where: { id: userId },
      data: { antiPhishing: cleaned },
    });

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: 'anti_phishing_set',
      status: 'success',
      targetUserId: userId,
      entityType: 'user',
      entityId: userId,
      metadata: {},
    });

    return res.json({ success: true, message: 'Anti-phishing code updated. It will appear in all official Bitegit emails.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to update anti-phishing code' });
  }
};

// ─── Login History ────────────────────────────────────────────────────────────
export const getLoginHistory = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const page  = Math.max(1, parseInt(req.query.page  as string) || 1);
    const limit = Math.min(50, parseInt(req.query.limit as string) || 20);
    const skip  = (page - 1) * limit;

    const [total, records] = await Promise.all([
      prisma.loginHistory.count({ where: { userId } }),
      prisma.loginHistory.findMany({
        where: { userId },
        orderBy: { ts: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          ipAddress: true,
          location: true,
          success: true,
          failureReason: true,
          ts: true,
          deviceId: true,
        },
      }),
    ]);

    return res.json({
      success: true,
      data: records,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch login history' });
  }
};

// ─── Sessions ─────────────────────────────────────────────────────────────────
export const getSessions = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;

    const sessions = await prisma.session.findMany({
      where: { userId, revoked: false, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        ipAddress: true,
        userAgent: true,
        createdAt: true,
        expiresAt: true,
        device: {
          select: { name: true, location: true, lastSeen: true },
        },
      },
    });

    return res.json({ success: true, data: sessions });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to fetch sessions' });
  }
};

// ─── Revoke Session ───────────────────────────────────────────────────────────
export const revokeSession = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const { sessionId } = req.params;

    const session = await prisma.session.findFirst({
      where: { id: sessionId, userId, revoked: false },
    });

    if (!session) {
      return res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Session not found' });
    }

    await prisma.session.update({ where: { id: sessionId }, data: { revoked: true } });

    await safeLogAuditEvent({
      req,
      category: 'auth',
      action: 'session_revoked',
      status: 'success',
      targetUserId: userId,
      entityType: 'session',
      entityId: sessionId,
      metadata: { ip: getClientIp(req) },
    });

    return res.json({ success: true, message: 'Session revoked successfully' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, message: 'Failed to revoke session' });
  }
};
