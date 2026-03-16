import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import speakeasy from 'speakeasy';
import qrcode from 'qrcode';
import prisma from '../config/database';
import redis from '../config/redis';
import { generateAccessToken, generateRefreshToken, verifyRefreshToken } from '../utils/jwt';

// ─── Register ────────────────────────────────────────────────────────────────
export const register = async (req: Request, res: Response) => {
  try {
    const { email, password, referralCode } = req.body;

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ success: false, code: 'EMAIL_EXISTS', message: 'Email already registered' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const myReferralCode = Math.random().toString(36).substring(2, 12).toUpperCase();

    let referredById: string | undefined;
    if (referralCode) {
      const referrer = await prisma.user.findUnique({ where: { referralCode } });
      if (referrer) referredById = referrer.id;
    }

    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        referralCode: myReferralCode,
        referredById,
      },
    });

    // Store email verification token in Redis (24h)
    const verifyToken = uuidv4();
    await redis.setex(`email_verify:${verifyToken}`, 86400, user.id);

    console.log(`📧 Email verification token for ${email}: ${verifyToken}`);

    return res.status(201).json({
      success: true,
      userId: user.id,
      email: user.email,
      status: 'email_verification_required',
      message: 'Verification email sent',
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Registration failed' });
  }
};

// ─── Verify Email ─────────────────────────────────────────────────────────────
export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const { token } = req.body;
    const userId = await redis.get(`email_verify:${token}`);
    if (!userId) {
      return res.status(400).json({ success: false, code: 'INVALID_TOKEN', message: 'Invalid or expired token' });
    }

    await prisma.user.update({ where: { id: userId }, data: { emailVerified: true } });
    await redis.del(`email_verify:${token}`);

    return res.json({ success: true, message: 'Email verified successfully', userId });
  } catch (err) {
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Verification failed' });
  }
};

// ─── Login ────────────────────────────────────────────────────────────────────
export const login = async (req: Request, res: Response) => {
  try {
    const { email, password, twoFaCode, deviceFingerprint } = req.body;
    const ip = req.ip || 'unknown';

    // Check login attempts
    const attempts = await redis.get(`login_attempts:${ip}:${email}`);
    if (attempts && parseInt(attempts) >= 5) {
      return res.status(429).json({ success: false, code: 'RATE_LIMITED', message: 'Too many failed attempts. Try after 15 minutes.' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      await redis.incr(`login_attempts:${ip}:${email}`);
      await redis.expire(`login_attempts:${ip}:${email}`, 900);
      return res.status(401).json({ success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ success: false, code: 'ACCOUNT_SUSPENDED', message: `Account suspended until ${user.suspendedUntil}` });
    }

    const validPassword = await bcrypt.compare(password, user.passwordHash);
    if (!validPassword) {
      await redis.incr(`login_attempts:${ip}:${email}`);
      await redis.expire(`login_attempts:${ip}:${email}`, 900);
      await prisma.loginHistory.create({ data: { userId: user.id, ipAddress: ip, success: false, failureReason: 'wrong_password' } });
      return res.status(401).json({ success: false, code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    }

    // 2FA check
    if (user.totpEnabled) {
      if (!twoFaCode) {
        return res.status(403).json({ success: false, code: '2FA_REQUIRED', message: '2FA code required' });
      }
      const valid = speakeasy.totp.verify({
        secret: user.totpSecret!,
        encoding: 'base32',
        token: twoFaCode,
        window: 1,
      });
      if (!valid) {
        return res.status(401).json({ success: false, code: 'INVALID_2FA', message: 'Invalid 2FA code' });
      }
    }

    // Clear login attempts on success
    await redis.del(`login_attempts:${ip}:${email}`);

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
      data: { userId: user.id, ipAddress: ip, deviceId: device?.id, success: true },
    });

    return res.json({
      success: true,
      accessToken,
      refreshToken,
      expiresIn: 900,
      user: {
        userId: user.id,
        email: user.email,
        kycLevel: user.kycLevel,
        vip: user.vipLevel,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ success: false, code: 'INTERNAL_ERROR', message: 'Login failed' });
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
      return res.json({ success: true, message: 'Logged out from all devices', sessionsRevoked: count.count });
    }

    if (token) {
      await prisma.session.updateMany({ where: { refreshToken: token }, data: { revoked: true } });
    }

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

    return res.json({ success: true, secret: secret.base32, qrUri, backupCodes: [] });
  } catch {
    return res.status(500).json({ success: false, message: '2FA setup failed' });
  }
};

// ─── 2FA Enable ───────────────────────────────────────────────────────────────
export const enable2FA = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.userId;
    const { twoFaCode } = req.body;

    const secret = await redis.get(`totp_setup:${userId}`);
    if (!secret) return res.status(400).json({ success: false, message: '2FA setup session expired. Start over.' });

    const valid = speakeasy.totp.verify({ secret, encoding: 'base32', token: twoFaCode, window: 1 });
    if (!valid) return res.status(400).json({ success: false, message: 'Invalid 2FA code' });

    await prisma.user.update({ where: { id: userId }, data: { totpSecret: secret, totpEnabled: true } });
    await redis.del(`totp_setup:${userId}`);

    return res.json({ success: true, message: '2FA enabled successfully' });
  } catch {
    return res.status(500).json({ success: false, message: '2FA enable failed' });
  }
};

// ─── Forgot Password ──────────────────────────────────────────────────────────
export const forgotPassword = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });

    if (user) {
      const resetToken = uuidv4();
      await redis.setex(`pwd_reset:${resetToken}`, 3600, user.id);
      console.log(`🔑 Password reset token for ${email}: ${resetToken}`);
    }

    return res.json({ success: true, message: 'Password reset email sent if account exists' });
  } catch {
    return res.status(500).json({ success: false, message: 'Request failed' });
  }
};

// ─── Reset Password ───────────────────────────────────────────────────────────
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;
    const userId = await redis.get(`pwd_reset:${token}`);
    if (!userId) return res.status(400).json({ success: false, message: 'Invalid or expired reset token' });

    const passwordHash = await bcrypt.hash(newPassword, 12);
    await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
    await prisma.session.updateMany({ where: { userId, revoked: false }, data: { revoked: true } });
    await redis.del(`pwd_reset:${token}`);

    return res.json({ success: true, message: 'Password reset successfully' });
  } catch {
    return res.status(500).json({ success: false, message: 'Reset failed' });
  }
};
