import prisma from '../config/database';

type VipTier = {
  level: number;
  label: string;
  minVolume: number;
  minBgb: number;
  makerFeePct: number;
  takerFeePct: number;
  withdrawLimit: string;
};

const DAY_30_MS = 30 * 24 * 60 * 60 * 1000;

export const VIP_TIERS: VipTier[] = [
  { level: 0, label: 'Regular User', minVolume: 0, minBgb: 0, makerFeePct: 0.1, takerFeePct: 0.1, withdrawLimit: '$100K' },
  { level: 1, label: 'VIP 1', minVolume: 10_000, minBgb: 0, makerFeePct: 0.08, takerFeePct: 0.09, withdrawLimit: '$300K' },
  { level: 2, label: 'VIP 2', minVolume: 50_000, minBgb: 100, makerFeePct: 0.06, takerFeePct: 0.08, withdrawLimit: '$1M' },
  { level: 3, label: 'VIP 3', minVolume: 250_000, minBgb: 500, makerFeePct: 0.04, takerFeePct: 0.06, withdrawLimit: '$3M' },
  { level: 4, label: 'VIP 4', minVolume: 2_500_000, minBgb: 2_000, makerFeePct: 0.02, takerFeePct: 0.04, withdrawLimit: '$10M' },
  { level: 5, label: 'VIP 5', minVolume: 25_000_000, minBgb: 5_000, makerFeePct: 0, takerFeePct: 0.02, withdrawLimit: 'Unlimited' },
];

const VIP_EXCLUSIVE_BENEFITS = [
  {
    icon: 'account-tie-outline',
    title: 'Dedicated Account Manager',
    description: 'Personalized support and concierge onboarding for higher-tier traders.',
  },
  {
    icon: 'headset',
    title: 'Priority Customer Support',
    description: 'VIP tickets are routed into a faster operational queue.',
  },
  {
    icon: 'trophy-outline',
    title: 'Exclusive Trading Events',
    description: 'Early access to premium competitions and launchpad allocations.',
  },
  {
    icon: 'handshake-outline',
    title: 'Fee Negotiation',
    description: 'Institutional-scale users can request custom commercial terms.',
  },
  {
    icon: 'speedometer-outline',
    title: 'Higher API Limits',
    description: 'Burstier automation and broader account telemetry for power users.',
  },
];

function toNumber(value: unknown) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatUsdNumber(value: number) {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 1_000 ? 0 : 2,
    maximumFractionDigits: value >= 1_000 ? 0 : 2,
  });
}

export function getVipTier(level: number) {
  return VIP_TIERS.find((tier) => tier.level === level) || VIP_TIERS[0];
}

export function getVipReferralRatePct(level: number) {
  if (level >= 3) return 30;
  if (level >= 1) return 25;
  return 20;
}

export function getVipFeeRates(level: number) {
  const tier = getVipTier(level);
  return {
    makerRate: tier.makerFeePct / 100,
    takerRate: tier.takerFeePct / 100,
    makerFeePct: tier.makerFeePct,
    takerFeePct: tier.takerFeePct,
  };
}

export function computeVipLevel(volume30d: number, bgbBalance: number) {
  let level = 0;

  for (const tier of VIP_TIERS) {
    if (volume30d >= tier.minVolume && bgbBalance >= tier.minBgb) {
      level = tier.level;
    }
  }

  return level;
}

export async function getVipMetrics(userId: string) {
  const since = new Date(Date.now() - DAY_30_MS);

  const [volumeAgg, bgbAgg] = await Promise.all([
    prisma.fill.aggregate({
      where: { userId, createdAt: { gte: since } },
      _sum: { quoteQty: true },
    }),
    prisma.walletAccount.aggregate({
      where: { userId, currency: 'BGB' },
      _sum: { balance: true },
    }),
  ]);

  const tradingVolume30d = toNumber(volumeAgg._sum.quoteQty);
  const bgbBalance = toNumber(bgbAgg._sum.balance);
  const level = computeVipLevel(tradingVolume30d, bgbBalance);

  return { tradingVolume30d, bgbBalance, level };
}

export async function syncUserVipLevel(userId: string) {
  const metrics = await getVipMetrics(userId);

  await prisma.user.update({
    where: { id: userId },
    data: { vipLevel: metrics.level },
  });

  return metrics;
}

export async function getVipSummary(userId: string) {
  const metrics = await syncUserVipLevel(userId);
  const currentTier = getVipTier(metrics.level);
  const nextTier = VIP_TIERS.find((tier) => tier.level > metrics.level) || null;
  const volumeProgress = nextTier && nextTier.minVolume > 0
    ? Math.min(metrics.tradingVolume30d / nextTier.minVolume, 1)
    : 1;
  const bgbProgress = nextTier && nextTier.minBgb > 0
    ? Math.min(metrics.bgbBalance / nextTier.minBgb, 1)
    : 1;
  const progressPct = nextTier ? Math.round(Math.min(volumeProgress, bgbProgress) * 100) : 100;
  const currentRates = getVipFeeRates(metrics.level);

  return {
    currentLevel: metrics.level,
    currentTitle: currentTier.label,
    tradingVolume30d: metrics.tradingVolume30d.toFixed(2),
    bgbBalance: metrics.bgbBalance.toFixed(2),
    referralRatePct: getVipReferralRatePct(metrics.level),
    progressPct,
    nextTier: nextTier
      ? {
          level: nextTier.level,
          minVolume: nextTier.minVolume.toFixed(2),
          minBgb: nextTier.minBgb.toFixed(2),
          remainingVolume: Math.max(nextTier.minVolume - metrics.tradingVolume30d, 0).toFixed(2),
          remainingBgb: Math.max(nextTier.minBgb - metrics.bgbBalance, 0).toFixed(2),
        }
      : null,
    currentTier: {
      level: currentTier.level,
      label: currentTier.label,
      makerFeePct: currentRates.makerFeePct.toFixed(2),
      takerFeePct: currentRates.takerFeePct.toFixed(2),
      withdrawLimit: currentTier.withdrawLimit,
    },
    tiers: VIP_TIERS.map((tier) => ({
      level: tier.level,
      label: tier.label,
      minVolume: tier.minVolume.toFixed(2),
      minVolumeLabel: `$${formatUsdNumber(tier.minVolume)}`,
      minBgb: tier.minBgb.toFixed(2),
      makerFeePct: tier.makerFeePct.toFixed(2),
      takerFeePct: tier.takerFeePct.toFixed(2),
      withdrawLimit: tier.withdrawLimit,
      unlocked: tier.level <= metrics.level,
    })),
    exclusiveBenefits: VIP_EXCLUSIVE_BENEFITS,
  };
}
