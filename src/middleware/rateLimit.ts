import { NextFunction, Request, Response } from 'express';
import redis from '../config/redis';
import { getClientIp } from '../utils/request';

type LimiterOptions = {
  prefix: string;
  windowMs: number;
  max: number;
  message: { success: false; code: string; message: string };
  keyGenerator?: (req: Request) => string;
};

function createRedisRateLimiter(options: LimiterOptions) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const subject = options.keyGenerator ? options.keyGenerator(req) : getClientIp(req);
    const key = `ratelimit:${options.prefix}:${subject}`;

    try {
      const hits = await redis.incr(key);
      if (hits === 1) {
        await redis.pexpire(key, options.windowMs);
      }

      const ttlMs = await redis.pttl(key);
      const resetSeconds = Math.max(0, Math.ceil((ttlMs > 0 ? ttlMs : options.windowMs) / 1000));
      const remaining = Math.max(0, options.max - hits);

      res.setHeader('RateLimit-Limit', String(options.max));
      res.setHeader('RateLimit-Remaining', String(remaining));
      res.setHeader('RateLimit-Reset', String(resetSeconds));

      if (hits > options.max) {
        res.setHeader('Retry-After', String(resetSeconds));
        res.status(429).json(options.message);
        return;
      }

      next();
    } catch (err) {
      console.error(`Redis rate limiter failed for ${options.prefix}:`, err);
      next();
    }
  };
}

export const generalLimiter = createRedisRateLimiter({
  prefix: 'general',
  windowMs: 60 * 1000,
  max: 120,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests, slow down.' },
});

export const authLimiter = createRedisRateLimiter({
  prefix: 'auth',
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many auth attempts, try after 15 minutes.' },
});

export const sensitiveLimiter = createRedisRateLimiter({
  prefix: 'sensitive',
  windowMs: 60 * 1000,
  max: 10,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests on this endpoint.' },
  keyGenerator: (req) => `${getClientIp(req)}:${req.path}`,
});

export const forgotPasswordLimiter = createRedisRateLimiter({
  prefix: 'forgot-password',
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many password reset requests.' },
});

export const adminLimiter = createRedisRateLimiter({
  prefix: 'admin',
  windowMs: 60 * 1000,
  max: 90,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many admin requests, slow down.' },
});

export const adminWriteLimiter = createRedisRateLimiter({
  prefix: 'admin-write',
  windowMs: 10 * 60 * 1000,
  max: 60,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many admin write requests. Try again later.' },
  keyGenerator: (req) => `${getClientIp(req)}:${req.method}:${req.path}`,
});
