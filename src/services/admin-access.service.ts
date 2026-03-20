import prisma from '../config/database';

function normalizeIp(ipAddress: string) {
  return ipAddress.trim();
}

function envAllowedIps() {
  return String(process.env.ADMIN_ALLOWED_IPS || '')
    .split(',')
    .map((value) => normalizeIp(value))
    .filter(Boolean);
}

export function isAdminIpAllowlistStrictlyRequired() {
  return process.env.ENFORCE_ADMIN_IP_ALLOWLIST === 'true';
}

export async function listAdminAllowedIps() {
  return prisma.adminAllowedIp.findMany({
    where: {
      active: true,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    orderBy: [{ createdAt: 'desc' }],
  });
}

export async function addAdminAllowedIp(params: {
  ipAddress: string;
  label?: string | null;
  note?: string | null;
  createdByUserId?: string | null;
  expiresAt?: Date | null;
}) {
  const ipAddress = normalizeIp(params.ipAddress);
  return prisma.adminAllowedIp.upsert({
    where: { ipAddress },
    create: {
      ipAddress,
      label: params.label ?? null,
      note: params.note ?? null,
      createdByUserId: params.createdByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
    update: {
      label: params.label ?? null,
      note: params.note ?? null,
      createdByUserId: params.createdByUserId ?? null,
      expiresAt: params.expiresAt ?? null,
      active: true,
    },
  });
}

export async function removeAdminAllowedIp(id: string) {
  return prisma.adminAllowedIp.update({
    where: { id },
    data: {
      active: false,
      expiresAt: null,
    },
  });
}

export async function getAdminIpAccessDecision(ipAddress: string) {
  if (!isAdminIpAllowlistStrictlyRequired()) {
    return { allowed: true as const, enforced: false, source: 'disabled' as const };
  }

  const normalizedIp = normalizeIp(ipAddress);
  const envIps = envAllowedIps();
  const dbEntries = await listAdminAllowedIps();

  const allowlistEnabled = envIps.length > 0 || dbEntries.length > 0;
  if (!allowlistEnabled) {
    return { allowed: true as const, enforced: false, source: 'bootstrap' as const };
  }

  if (envIps.includes(normalizedIp)) {
    return { allowed: true as const, enforced: true, source: 'env' as const };
  }

  const dbMatch = dbEntries.find((entry) => entry.ipAddress === normalizedIp);
  if (dbMatch) {
    return { allowed: true as const, enforced: true, source: 'database' as const, entry: dbMatch };
  }

  return { allowed: false as const, enforced: true, source: 'allowlist' as const };
}

export function isAdminTwoFaStrictlyRequired() {
  return process.env.ENFORCE_ADMIN_2FA === 'true' || process.env.NODE_ENV === 'production';
}
