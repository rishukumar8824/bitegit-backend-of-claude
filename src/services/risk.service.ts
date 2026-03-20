import crypto from 'crypto';
import { Prisma } from '@prisma/client';
import prisma from '../config/database';
import redis from '../config/redis';
import { io } from '../server';

const DEFAULT_RISK_CONFIG_ID = 'default';

type JsonRecord = Record<string, unknown>;

function ipCacheKey(ipAddress: string) {
  const hash = crypto.createHash('sha256').update(ipAddress).digest('hex');
  return `security:blocked_ip:${hash}`;
}

function countryCacheKey(countryCode: string) {
  return `security:blocked_country:${countryCode.toUpperCase()}`;
}

function toJsonRecord(value: unknown): JsonRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as JsonRecord;
}

function toJsonValue(value: JsonRecord | undefined) {
  return (value ?? {}) as Prisma.InputJsonValue;
}

function toNumber(value: unknown, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function normalizeSeverity(score: number): 'low' | 'medium' | 'high' | 'critical' {
  if (score >= 85) return 'critical';
  if (score >= 65) return 'high';
  if (score >= 35) return 'medium';
  return 'low';
}

function normalizeCountryCode(countryCode: string) {
  return countryCode.trim().toUpperCase();
}

async function syncBlockedIpCache(entry: { ipAddress: string; active: boolean; expiresAt: Date | null }) {
  const key = ipCacheKey(entry.ipAddress);

  if (!entry.active) {
    await redis.del(key);
    return;
  }

  const payload = JSON.stringify({
    ipAddress: entry.ipAddress,
    active: entry.active,
    expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null,
  });

  if (entry.expiresAt) {
    const ttlSec = Math.max(Math.ceil((entry.expiresAt.getTime() - Date.now()) / 1000), 0);
    if (ttlSec <= 0) {
      await redis.del(key);
      return;
    }
    await redis.setex(key, ttlSec, payload);
    return;
  }

  await redis.set(key, payload);
}

async function syncBlockedCountryCache(entry: { countryCode: string; active: boolean; expiresAt: Date | null }) {
  const key = countryCacheKey(entry.countryCode);

  if (!entry.active) {
    await redis.del(key);
    return;
  }

  const payload = JSON.stringify({
    countryCode: normalizeCountryCode(entry.countryCode),
    active: entry.active,
    expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null,
  });

  if (entry.expiresAt) {
    const ttlSec = Math.max(Math.ceil((entry.expiresAt.getTime() - Date.now()) / 1000), 0);
    if (ttlSec <= 0) {
      await redis.del(key);
      return;
    }
    await redis.setex(key, ttlSec, payload);
    return;
  }

  await redis.set(key, payload);
}

export async function warmBlockedIpCache() {
  const [existingIpKeys, existingCountryKeys, blockedIps, blockedCountries] = await Promise.all([
    redis.keys('security:blocked_ip:*'),
    redis.keys('security:blocked_country:*'),
    prisma.blockedIp.findMany({
      where: {
        active: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    }),
    prisma.blockedCountry.findMany({
      where: {
        active: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    }),
  ]);

  if (existingIpKeys.length > 0) {
    await redis.del(...existingIpKeys);
  }
  if (existingCountryKeys.length > 0) {
    await redis.del(...existingCountryKeys);
  }

  await Promise.all([
    ...blockedIps.map((entry) => syncBlockedIpCache(entry)),
    ...blockedCountries.map((entry) => syncBlockedCountryCache(entry)),
  ]);
}

export async function getRiskConfig() {
  return prisma.riskConfig.upsert({
    where: { id: DEFAULT_RISK_CONFIG_ID },
    update: {},
    create: { id: DEFAULT_RISK_CONFIG_ID },
  });
}

export async function updateRiskConfig(input: {
  maxLeverage?: number;
  maxWithdrawalAmount?: number;
  minWithdrawalAmount?: number;
  amlRiskThreshold?: number;
  velocityWindowMinutes?: number;
  velocityMaxWithdrawals?: number;
  autoBlockHighRiskIps?: boolean;
}) {
  return prisma.riskConfig.upsert({
    where: { id: DEFAULT_RISK_CONFIG_ID },
    create: {
      id: DEFAULT_RISK_CONFIG_ID,
      ...(input.maxLeverage !== undefined ? { maxLeverage: input.maxLeverage } : {}),
      ...(input.maxWithdrawalAmount !== undefined ? { maxWithdrawalAmount: input.maxWithdrawalAmount } : {}),
      ...(input.minWithdrawalAmount !== undefined ? { minWithdrawalAmount: input.minWithdrawalAmount } : {}),
      ...(input.amlRiskThreshold !== undefined ? { amlRiskThreshold: input.amlRiskThreshold } : {}),
      ...(input.velocityWindowMinutes !== undefined ? { velocityWindowMinutes: input.velocityWindowMinutes } : {}),
      ...(input.velocityMaxWithdrawals !== undefined ? { velocityMaxWithdrawals: input.velocityMaxWithdrawals } : {}),
      ...(input.autoBlockHighRiskIps !== undefined ? { autoBlockHighRiskIps: input.autoBlockHighRiskIps } : {}),
    },
    update: {
      ...(input.maxLeverage !== undefined ? { maxLeverage: input.maxLeverage } : {}),
      ...(input.maxWithdrawalAmount !== undefined ? { maxWithdrawalAmount: input.maxWithdrawalAmount } : {}),
      ...(input.minWithdrawalAmount !== undefined ? { minWithdrawalAmount: input.minWithdrawalAmount } : {}),
      ...(input.amlRiskThreshold !== undefined ? { amlRiskThreshold: input.amlRiskThreshold } : {}),
      ...(input.velocityWindowMinutes !== undefined ? { velocityWindowMinutes: input.velocityWindowMinutes } : {}),
      ...(input.velocityMaxWithdrawals !== undefined ? { velocityMaxWithdrawals: input.velocityMaxWithdrawals } : {}),
      ...(input.autoBlockHighRiskIps !== undefined ? { autoBlockHighRiskIps: input.autoBlockHighRiskIps } : {}),
    },
  });
}

export async function listBlockedIps() {
  return prisma.blockedIp.findMany({
    where: {
      active: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: { createdAt: 'desc' },
  });
}

export async function addBlockedIp(params: {
  ipAddress: string;
  reason?: string;
  blockedByUserId?: string;
  expiresAt?: Date | null;
}) {
  const entry = await prisma.blockedIp.upsert({
    where: { ipAddress: params.ipAddress },
    create: {
      ipAddress: params.ipAddress,
      reason: params.reason ?? null,
      blockedByUserId: params.blockedByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
    update: {
      reason: params.reason ?? null,
      blockedByUserId: params.blockedByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
  });

  await syncBlockedIpCache(entry);
  return entry;
}

export async function removeBlockedIp(id: string) {
  const entry = await prisma.blockedIp.update({
    where: { id },
    data: { active: false, expiresAt: null },
  });
  await syncBlockedIpCache(entry);
  return entry;
}

export async function getBlockedIpByRequestIp(ipAddress: string) {
  const cached = await redis.get(ipCacheKey(ipAddress));
  if (!cached) return null;

  const data = JSON.parse(cached) as { ipAddress: string; active: boolean; expiresAt: string | null };
  if (data.expiresAt && new Date(data.expiresAt).getTime() <= Date.now()) {
    await redis.del(ipCacheKey(ipAddress));
    return null;
  }

  return data;
}

export async function listBlockedCountries() {
  return prisma.blockedCountry.findMany({
    where: {
      active: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: [{ countryCode: 'asc' }],
  });
}

export async function addBlockedCountry(params: {
  countryCode: string;
  countryName?: string | null;
  reason?: string;
  blockedByUserId?: string;
  expiresAt?: Date | null;
}) {
  const countryCode = normalizeCountryCode(params.countryCode);
  const entry = await prisma.blockedCountry.upsert({
    where: { countryCode },
    create: {
      countryCode,
      countryName: params.countryName ?? null,
      reason: params.reason ?? null,
      blockedByUserId: params.blockedByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
    update: {
      countryName: params.countryName ?? null,
      reason: params.reason ?? null,
      blockedByUserId: params.blockedByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
  });

  await syncBlockedCountryCache(entry);
  return entry;
}

export async function removeBlockedCountry(id: string) {
  const entry = await prisma.blockedCountry.update({
    where: { id },
    data: { active: false, expiresAt: null },
  });
  await syncBlockedCountryCache(entry);
  return entry;
}

export async function getBlockedCountryByCode(countryCode: string) {
  const normalized = normalizeCountryCode(countryCode);
  const cached = await redis.get(countryCacheKey(normalized));
  if (!cached) return null;

  const data = JSON.parse(cached) as { countryCode: string; active: boolean; expiresAt: string | null };
  if (data.expiresAt && new Date(data.expiresAt).getTime() <= Date.now()) {
    await redis.del(countryCacheKey(normalized));
    return null;
  }

  return data;
}

export async function createSecurityEvent(params: {
  userId?: string | null;
  type: string;
  severity: string;
  status?: string;
  riskScore?: number;
  title?: string | null;
  reason?: string | null;
  ipAddress?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: JsonRecord;
}) {
  const event = await prisma.securityEvent.create({
    data: {
      userId: params.userId ?? null,
      type: params.type,
      severity: params.severity,
      status: params.status ?? 'open',
      riskScore: params.riskScore ?? 0,
      title: params.title ?? null,
      reason: params.reason ?? null,
      ipAddress: params.ipAddress ?? null,
      entityType: params.entityType ?? null,
      entityId: params.entityId ?? null,
      metadata: toJsonValue(params.metadata),
    },
  });

  io.to('admin').emit('security:event', event);
  return event;
}

export async function listSuspiciousEvents(limit = 20) {
  return prisma.securityEvent.findMany({
    where: { status: { in: ['open', 'in_review'] } },
    orderBy: [{ riskScore: 'desc' }, { createdAt: 'desc' }],
    take: limit,
  });
}

export async function createComplianceFlag(params: {
  userId?: string | null;
  type: string;
  severity: string;
  status?: string;
  source?: string;
  reason: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: JsonRecord;
  linkedEventId?: string | null;
  createdByUserId?: string | null;
}) {
  const flag = await prisma.complianceFlag.create({
    data: {
      userId: params.userId ?? null,
      type: params.type,
      severity: params.severity,
      status: params.status ?? 'open',
      source: params.source ?? 'manual',
      reason: params.reason,
      entityType: params.entityType ?? null,
      entityId: params.entityId ?? null,
      metadata: toJsonValue(params.metadata),
      linkedEventId: params.linkedEventId ?? null,
      createdByUserId: params.createdByUserId ?? null,
    },
  });

  io.to('admin').emit('compliance:flag', flag);
  return flag;
}

export async function listComplianceFlags(input: { limit?: number; status?: string } = {}) {
  return prisma.complianceFlag.findMany({
    where: input.status ? { status: input.status } : undefined,
    orderBy: [{ createdAt: 'desc' }],
    take: input.limit ?? 40,
  });
}

export async function updateComplianceFlagStatus(params: {
  id: string;
  status: string;
  reviewedByUserId?: string | null;
  reviewNote?: string | null;
}) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.complianceFlag.findUnique({
      where: { id: params.id },
      select: {
        id: true,
        linkedEventId: true,
        entityType: true,
        entityId: true,
      },
    });

    if (!existing) {
      const error = new Error('Compliance flag not found') as Error & { code?: string };
      error.code = 'P2025';
      throw error;
    }

    const updated = await tx.complianceFlag.update({
      where: { id: params.id },
      data: {
        status: params.status,
        reviewedByUserId: params.reviewedByUserId ?? null,
        reviewNote: params.reviewNote ?? null,
        reviewedAt: new Date(),
      },
    });

    const eventFilter = existing.linkedEventId
      ? { id: existing.linkedEventId }
      : existing.entityType && existing.entityId
        ? { entityType: existing.entityType, entityId: existing.entityId, status: { in: ['open', 'in_review'] } }
        : null;

    if (eventFilter) {
      await tx.securityEvent.updateMany({
        where: eventFilter,
        data: {
          status: params.status,
          reviewedByUserId: params.reviewedByUserId ?? null,
          reviewNote: params.reviewNote ?? null,
          reviewedAt: new Date(),
        },
      });
    }

    return updated;
  });
}

export async function resolveSecurityItemsForEntity(params: {
  entityType: string;
  entityId: string;
  reviewedByUserId?: string | null;
  reviewNote?: string | null;
}) {
  const reviewNote = params.reviewNote ?? null;

  await prisma.$transaction([
    prisma.securityEvent.updateMany({
      where: { entityType: params.entityType, entityId: params.entityId, status: { in: ['open', 'in_review'] } },
      data: {
        status: 'resolved',
        reviewedByUserId: params.reviewedByUserId ?? null,
        reviewNote,
        reviewedAt: new Date(),
      },
    }),
    prisma.complianceFlag.updateMany({
      where: { entityType: params.entityType, entityId: params.entityId, status: { in: ['open', 'in_review'] } },
      data: {
        status: 'resolved',
        reviewedByUserId: params.reviewedByUserId ?? null,
        reviewNote,
        reviewedAt: new Date(),
      },
    }),
  ]);
}

export async function evaluateWithdrawalRisk(params: {
  userId: string;
  currency: string;
  network: string;
  address: string;
  amount: number;
  ipAddress: string;
}) {
  const config = await getRiskConfig();
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

  const [user, whitelistEntry, recentWithdrawals, knownLoginIp, lastSecurityEvent] = await Promise.all([
    prisma.user.findUnique({
      where: { id: params.userId },
      select: { id: true, email: true, phoneVerified: true, kycLevel: true, status: true },
    }),
    prisma.whitelistAddress.findFirst({
      where: {
        userId: params.userId,
        currency: params.currency,
        network: params.network,
        address: params.address,
      },
      select: { id: true },
    }),
    prisma.withdrawal.aggregate({
      where: {
        userId: params.userId,
        requestedAt: { gte: since24h },
        status: { notIn: ['cancelled', 'failed', 'rejected'] },
      },
      _count: { id: true },
      _sum: { amount: true },
    }),
    prisma.loginHistory.findFirst({
      where: { userId: params.userId, success: true, ipAddress: params.ipAddress },
      select: { id: true },
    }),
    prisma.securityEvent.findFirst({
      where: { userId: params.userId, status: { in: ['open', 'in_review'] } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, severity: true, createdAt: true },
    }),
  ]);

  const maxDaily = toNumber(config.maxWithdrawalAmount, 50000);
  const minWithdrawal = toNumber(config.minWithdrawalAmount, 10);
  const amlThreshold = config.amlRiskThreshold ?? 75;
  const velocityMax = config.velocityMaxWithdrawals ?? 5;
  const recentCount = Number(recentWithdrawals._count.id || 0);
  const recentVolume = toNumber(recentWithdrawals._sum.amount, 0);

  let score = 0;
  const reasons: string[] = [];

  if (params.amount < minWithdrawal) {
    reasons.push(`below_platform_minimum:${minWithdrawal}`);
  }

  if (params.amount >= maxDaily * 0.75) {
    score += 35;
    reasons.push('large_single_withdrawal');
  } else if (params.amount >= maxDaily * 0.35) {
    score += 20;
    reasons.push('elevated_single_withdrawal');
  }

  if (!whitelistEntry) {
    score += 20;
    reasons.push('new_destination_address');
  }

  if (!knownLoginIp) {
    score += 15;
    reasons.push('withdrawal_from_unseen_ip');
  }

  if (recentCount >= Math.max(velocityMax - 1, 2)) {
    score += 20;
    reasons.push('high_withdrawal_velocity');
  }

  if (recentVolume + params.amount > maxDaily * 0.9) {
    score += 35;
    reasons.push('approaching_platform_daily_limit');
  }

  if ((user?.kycLevel ?? 0) <= 1 && params.amount >= 1000) {
    score += 15;
    reasons.push('large_amount_for_low_kyc');
  }

  if (!user?.phoneVerified) {
    score += 10;
    reasons.push('phone_not_verified');
  }

  if (lastSecurityEvent && ['high', 'critical'].includes(String(lastSecurityEvent.severity).toLowerCase())) {
    score += 10;
    reasons.push('recent_open_security_event');
  }

  const severity = normalizeSeverity(score);
  const wouldExceedDailyPlatformLimit = recentVolume + params.amount > maxDaily;
  const requiresReview = wouldExceedDailyPlatformLimit || score >= amlThreshold || severity === 'critical';

  return {
    config,
    score,
    severity,
    reasons,
    requiresReview,
    recentCount,
    recentVolume,
    wouldExceedDailyPlatformLimit,
    platformMinWithdrawal: minWithdrawal,
    platformMaxWithdrawal: maxDaily,
    context: {
      knownLoginIp: Boolean(knownLoginIp),
      whitelistedAddress: Boolean(whitelistEntry),
      phoneVerified: Boolean(user?.phoneVerified),
      kycLevel: user?.kycLevel ?? 0,
    },
  };
}

export async function flagWithdrawalForReview(params: {
  userId: string;
  withdrawalId: string;
  ipAddress: string;
  riskScore: number;
  severity: string;
  reasons: string[];
  metadata?: JsonRecord;
}) {
  const reasonText = params.reasons.length > 0 ? params.reasons.join(', ') : 'manual_review_required';
  const event = await createSecurityEvent({
    userId: params.userId,
    type: 'withdrawal_risk',
    severity: params.severity,
    riskScore: params.riskScore,
    title: 'Withdrawal flagged for manual review',
    reason: reasonText,
    ipAddress: params.ipAddress,
    entityType: 'withdrawal',
    entityId: params.withdrawalId,
    metadata: params.metadata ?? {},
  });

  const flag = await createComplianceFlag({
    userId: params.userId,
    type: 'AML_REVIEW',
    severity: params.severity,
    source: 'system',
    reason: `Withdrawal ${params.withdrawalId} flagged for review: ${reasonText}`,
    entityType: 'withdrawal',
    entityId: params.withdrawalId,
    linkedEventId: event.id,
    metadata: {
      riskScore: params.riskScore,
      reasons: params.reasons,
      ...(params.metadata ?? {}),
    },
  });

  return { event, flag };
}
