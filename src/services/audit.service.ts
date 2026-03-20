import { Request } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import { getClientIp, getUserAgent } from '../utils/request';

export type AuditStatus = 'success' | 'failure' | 'attempt';

type JsonLike =
  | null
  | boolean
  | number
  | string
  | JsonLike[]
  | { [key: string]: JsonLike };

export interface AuditEventInput {
  req?: Request;
  actorUserId?: string | null;
  actorRole?: string | null;
  targetUserId?: string | null;
  category: string;
  action: string;
  status?: AuditStatus;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: unknown;
}

function sanitizeAuditValue(value: unknown, depth = 0): JsonLike {
  if (depth > 5) return '[truncated]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.length > 2000 ? `${value.slice(0, 1997)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeAuditValue(item, depth + 1));

  if (typeof value === 'object') {
    const maybeDecimal = value as { toString?: () => string; constructor?: { name?: string } };
    if (maybeDecimal.constructor?.name === 'Decimal' && typeof maybeDecimal.toString === 'function') {
      return maybeDecimal.toString();
    }

    const output: Record<string, JsonLike> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      output[key] = sanitizeAuditValue(nested, depth + 1);
    }
    return output;
  }

  return String(value);
}

function extractRequestId(req?: Request) {
  if (!req) return null;
  const requestId = req.headers['x-request-id'];
  if (typeof requestId === 'string') return requestId;
  if (Array.isArray(requestId) && requestId.length > 0) return requestId[0];
  return null;
}

export async function logAuditEvent(input: AuditEventInput) {
  const actorUserId = input.actorUserId ?? (input.req as any)?.user?.userId ?? null;
  const actorRole = input.actorRole ?? ((input.req as any)?.user?.role || null);
  const metadata = sanitizeAuditValue(input.metadata ?? {});

  return prisma.auditLog.create({
    data: {
      actorUserId,
      targetUserId: input.targetUserId ?? null,
      actorRole,
      category: input.category,
      action: input.action,
      status: input.status ?? 'success',
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      ipAddress: input.req ? getClientIp(input.req) : null,
      userAgent: input.req ? getUserAgent(input.req) : null,
      requestId: extractRequestId(input.req),
      metadata: metadata === null ? Prisma.JsonNull : (metadata as Prisma.InputJsonValue),
    },
  });
}

export async function safeLogAuditEvent(input: AuditEventInput) {
  try {
    return await logAuditEvent(input);
  } catch (error) {
    console.error('audit log write failed:', error);
    return null;
  }
}
