import { Request } from 'express';

function firstHeaderValue(value: string | string[] | undefined) {
  if (typeof value === 'string' && value.trim()) {
    return value.trim();
  }
  if (Array.isArray(value) && value.length > 0 && value[0]?.trim()) {
    return value[0].trim();
  }
  return null;
}

export function getClientIp(req: Request): string {
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }

    if (Array.isArray(forwarded) && forwarded.length > 0) {
      return forwarded[0].trim();
    }
  }

  return req.ip || (req.socket as any)?.remoteAddress || 'unknown';
}

export function getClientCountry(req: Request): string | null {
  const candidates = [
    firstHeaderValue(req.headers['x-country-code']),
    firstHeaderValue(req.headers['cf-ipcountry']),
    firstHeaderValue(req.headers['cloudfront-viewer-country']),
    firstHeaderValue(req.headers['x-vercel-ip-country']),
    firstHeaderValue(req.headers['x-appengine-country']),
    firstHeaderValue(req.headers['x-country']),
  ];

  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = candidate.toUpperCase();
    if (/^[A-Z]{2}$/.test(normalized) && !['XX', 'T1'].includes(normalized)) {
      return normalized;
    }
  }

  return null;
}

export function getUserAgent(req: Request): string {
  return String(req.headers['user-agent'] || 'Unknown device');
}
