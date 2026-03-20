import { NextFunction, Request, Response } from 'express';
import prisma from '../config/database';
import { getClientIp } from '../utils/request';

function deriveModule(pathname: string) {
  const normalized = pathname.replace(/^\/api\/v1\/?/, '');
  const segments = normalized.split('/').filter(Boolean);

  if (segments.length === 0) return { module: 'root', action: 'root' };

  if (segments[0] === 'admin') {
    return {
      module: segments[1] || 'admin',
      action: segments.slice(2).join('/') || segments[1] || 'dashboard',
    };
  }

  return {
    module: segments[0],
    action: segments.slice(1).join('/') || segments[0],
  };
}

export function requestMonitor(req: Request, res: Response, next: NextFunction) {
  if (!req.originalUrl.startsWith('/api/v1/')) {
    next();
    return;
  }

  const startedAt = Date.now();

  res.on('finish', () => {
    const pathname = req.originalUrl.split('?')[0];
    const { module, action } = deriveModule(pathname);
    const actor = (req as any).user;

    prisma.apiRequestLog.create({
      data: {
        userId: actor?.userId ?? null,
        role: actor?.role ?? null,
        method: req.method,
        path: pathname,
        module,
        action,
        statusCode: res.statusCode,
        durationMs: Date.now() - startedAt,
        ipAddress: getClientIp(req),
        requestId: typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : null,
      },
    }).catch((error) => {
      console.error('request monitor write failed:', error);
    });
  });

  next();
}
