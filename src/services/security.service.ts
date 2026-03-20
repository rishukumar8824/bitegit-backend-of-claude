import crypto from 'crypto';
import prisma from '../config/database';
import redis from '../config/redis';

type FailureRule = {
  maxAttempts: number;
  windowSec: number;
  lockSec: number;
};

export type LoginRiskFlag =
  | 'new_ip'
  | 'new_device'
  | 'rapid_ip_change'
  | 'admin_without_2fa'
  | 'admin_missing_device_fingerprint';

export class SecurityViolationError extends Error {
  code: string;
  status: number;
  retryAfter?: number;

  constructor(code: string, message: string, status = 429, retryAfter?: number) {
    super(message);
    this.name = 'SecurityViolationError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const LOGIN_IDENTIFIER_RULE: FailureRule = { maxAttempts: 5, windowSec: 15 * 60, lockSec: 15 * 60 };
const LOGIN_USER_RULE: FailureRule = { maxAttempts: 7, windowSec: 30 * 60, lockSec: 30 * 60 };
const LOGIN_IP_RULE: FailureRule = { maxAttempts: 25, windowSec: 15 * 60, lockSec: 15 * 60 };
const OTP_RULE: FailureRule = { maxAttempts: 5, windowSec: 10 * 60, lockSec: 15 * 60 };
const OTP_IP_RULE: FailureRule = { maxAttempts: 25, windowSec: 10 * 60, lockSec: 15 * 60 };
const WITHDRAW_RULE: FailureRule = { maxAttempts: 5, windowSec: 30 * 60, lockSec: 30 * 60 };

const WITHDRAWAL_REQUEST_WINDOW_SEC = 60 * 60;
const WITHDRAWAL_REQUEST_MAX = 5;

function stableSubject(subject: string) {
  return crypto.createHash('sha256').update(subject).digest('hex');
}

function attemptsKey(scope: string, subject: string) {
  return `security:attempts:${scope}:${stableSubject(subject)}`;
}

function lockKey(scope: string, subject: string) {
  return `security:lock:${scope}:${stableSubject(subject)}`;
}

function velocityKey(scope: string, subject: string) {
  return `security:velocity:${scope}:${stableSubject(subject)}`;
}

async function ttlSeconds(key: string) {
  const ttl = await redis.ttl(key);
  return ttl > 0 ? ttl : 0;
}

async function assertNotLocked(scope: string, subject: string, code: string, message: string) {
  const key = lockKey(scope, subject);
  const exists = await redis.exists(key);
  if (!exists) return;

  const retryAfter = await ttlSeconds(key);
  throw new SecurityViolationError(code, message, 429, retryAfter);
}

async function recordFailure(scope: string, subject: string, rule: FailureRule) {
  const attemptKey = attemptsKey(scope, subject);
  const count = await redis.incr(attemptKey);
  if (count === 1) {
    await redis.expire(attemptKey, rule.windowSec);
  }

  if (count >= rule.maxAttempts) {
    const nextLockKey = lockKey(scope, subject);
    await redis.setex(nextLockKey, rule.lockSec, '1');
    await redis.del(attemptKey);
    return { locked: true, retryAfter: rule.lockSec };
  }

  return { locked: false, count };
}

async function clearFailures(scope: string, subject: string) {
  await Promise.all([
    redis.del(attemptsKey(scope, subject)),
    redis.del(lockKey(scope, subject)),
  ]);
}

async function checkVelocity(scope: string, subject: string, windowSec: number, max: number, code: string, message: string) {
  const key = velocityKey(scope, subject);
  const current = parseInt((await redis.get(key)) || '0', 10);
  if (current >= max) {
    const retryAfter = await ttlSeconds(key);
    throw new SecurityViolationError(code, message, 429, retryAfter);
  }
}

async function bumpVelocity(scope: string, subject: string, windowSec: number) {
  const key = velocityKey(scope, subject);
  const count = await redis.incr(key);
  if (count === 1) {
    await redis.expire(key, windowSec);
  }
  return count;
}

export async function assertLoginAllowed(identifier: string, ip: string, userId?: string) {
  await Promise.all([
    assertNotLocked('login:identifier', identifier, 'LOGIN_TEMP_LOCKED', 'Too many failed login attempts. Try again later.'),
    assertNotLocked('login:ip', ip, 'LOGIN_TEMP_LOCKED', 'Too many failed login attempts from this IP. Try again later.'),
    userId
      ? assertNotLocked('login:user', userId, 'LOGIN_TEMP_LOCKED', 'Too many failed login attempts on this account. Try again later.')
      : Promise.resolve(),
  ]);
}

export async function recordFailedLogin(identifier: string, ip: string, userId?: string) {
  await Promise.all([
    recordFailure('login:identifier', identifier, LOGIN_IDENTIFIER_RULE),
    recordFailure('login:ip', ip, LOGIN_IP_RULE),
    userId ? recordFailure('login:user', userId, LOGIN_USER_RULE) : Promise.resolve(),
  ]);
}

export async function clearLoginFailures(identifier: string, ip: string, userId?: string) {
  await Promise.all([
    clearFailures('login:identifier', identifier),
    clearFailures('login:ip', ip),
    userId ? clearFailures('login:user', userId) : Promise.resolve(),
  ]);
}

export async function assertOtpVerificationAllowed(scope: string, subject: string, ip: string) {
  await Promise.all([
    assertNotLocked(`otp:${scope}:subject`, subject, 'OTP_TEMP_LOCKED', 'Too many invalid OTP attempts. Try again later.'),
    assertNotLocked(`otp:${scope}:ip`, ip, 'OTP_TEMP_LOCKED', 'Too many invalid OTP attempts from this IP. Try again later.'),
  ]);
}

export async function recordFailedOtpVerification(scope: string, subject: string, ip: string) {
  await Promise.all([
    recordFailure(`otp:${scope}:subject`, subject, OTP_RULE),
    recordFailure(`otp:${scope}:ip`, ip, OTP_IP_RULE),
  ]);
}

export async function clearOtpVerificationFailures(scope: string, subject: string, ip: string) {
  await Promise.all([
    clearFailures(`otp:${scope}:subject`, subject),
    clearFailures(`otp:${scope}:ip`, ip),
  ]);
}

export async function assertWithdrawalAllowed(userId: string, ip: string) {
  await Promise.all([
    assertNotLocked('withdraw:user', userId, 'WITHDRAW_TEMP_LOCKED', 'Withdrawals are temporarily locked on this account. Try again later.'),
    assertNotLocked('withdraw:ip', ip, 'WITHDRAW_TEMP_LOCKED', 'Too many failed withdrawal security checks from this IP. Try again later.'),
    checkVelocity(
      'withdraw:requests:user',
      userId,
      WITHDRAWAL_REQUEST_WINDOW_SEC,
      WITHDRAWAL_REQUEST_MAX,
      'WITHDRAW_RATE_LIMITED',
      'Too many withdrawal requests in a short period. Try again later.'
    ),
  ]);
}

export async function recordFailedWithdrawalChallenge(userId: string, ip: string) {
  await Promise.all([
    recordFailure('withdraw:user', userId, WITHDRAW_RULE),
    recordFailure('withdraw:ip', ip, WITHDRAW_RULE),
  ]);
}

export async function clearWithdrawalFailures(userId: string, ip: string) {
  await Promise.all([
    clearFailures('withdraw:user', userId),
    clearFailures('withdraw:ip', ip),
  ]);
}

export async function registerWithdrawalRequest(userId: string, ip: string) {
  await Promise.all([
    bumpVelocity('withdraw:requests:user', userId, WITHDRAWAL_REQUEST_WINDOW_SEC),
    bumpVelocity('withdraw:requests:ip', ip, WITHDRAWAL_REQUEST_WINDOW_SEC),
  ]);
}

export async function evaluateLoginRisk(input: {
  userId: string;
  ip: string;
  deviceFingerprint?: string;
  role: string;
  totpEnabled: boolean;
}) {
  const { userId, ip, deviceFingerprint, role, totpEnabled } = input;
  const flags: LoginRiskFlag[] = [];

  const [knownIp, lastSuccess, knownDevice] = await Promise.all([
    prisma.loginHistory.findFirst({
      where: { userId, success: true, ipAddress: ip },
      select: { id: true },
    }),
    prisma.loginHistory.findFirst({
      where: { userId, success: true },
      orderBy: { ts: 'desc' },
      select: { ipAddress: true, ts: true },
    }),
    deviceFingerprint
      ? prisma.device.findUnique({
          where: { userId_fingerprint: { userId, fingerprint: deviceFingerprint } },
          select: { id: true, trusted: true, lastSeen: true },
        })
      : Promise.resolve(null),
  ]);

  if (!knownIp) {
    flags.push('new_ip');
  }

  if (deviceFingerprint) {
    if (!knownDevice) {
      flags.push('new_device');
    }
  } else if (role === 'admin' || role === 'superadmin') {
    flags.push('admin_missing_device_fingerprint');
  }

  if (lastSuccess?.ipAddress && lastSuccess.ipAddress !== ip) {
    const sinceLastSuccessMs = Date.now() - new Date(lastSuccess.ts).getTime();
    if (sinceLastSuccessMs < 60 * 60 * 1000) {
      flags.push('rapid_ip_change');
    }
  }

  if ((role === 'admin' || role === 'superadmin') && !totpEnabled) {
    flags.push('admin_without_2fa');
  }

  return {
    suspicious: flags.length > 0,
    flags,
  };
}

export function describeLoginRisk(flags: LoginRiskFlag[], ip: string) {
  const reasons = flags.map((flag) => {
    switch (flag) {
      case 'new_ip':
        return `new IP ${ip}`;
      case 'new_device':
        return 'new device fingerprint';
      case 'rapid_ip_change':
        return 'rapid IP change';
      case 'admin_without_2fa':
        return 'admin account without 2FA';
      case 'admin_missing_device_fingerprint':
        return 'admin login without device fingerprint';
      default:
        return flag;
    }
  });

  return reasons.join(', ');
}
