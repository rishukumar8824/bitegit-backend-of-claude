import prisma from '../config/database';
import { syncUserVipLevel } from './vip.service';

function toNumber(value: unknown) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatUsd(value: number, decimals = 2) {
  return `$${value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 1_000 ? 0 : decimals,
    maximumFractionDigits: value >= 1_000 ? 0 : decimals,
  })}`;
}

function formatToken(value: number) {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: value >= 1000 ? 0 : 2,
    maximumFractionDigits: value >= 1000 ? 0 : 2,
  });
}

function buildDefaultProjects(now = new Date()) {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;

  return [
    {
      slug: 'nova-protocol',
      tokenSymbol: 'NOVA',
      tokenName: 'NovaProtocol',
      description: 'Next-gen Layer-2 scaling with ZK settlement and exchange-native liquidity access.',
      salePrice: 0.085,
      listingPrice: 0.14,
      totalRaiseTarget: 5_000_000,
      hardCap: 5_000_000,
      softCap: 2_000_000,
      totalAllocation: 58_823_529,
      minSubscription: 50,
      maxSubscription: 10_000,
      requiredVipLevel: 0,
      requiredKycLevel: 1,
      requiredHoldCurrency: 'BGB',
      requiredHoldAmount: 100,
      bannerColor: '#3b82f6',
      subscriptionStartsAt: new Date(now.getTime() - 8 * hour),
      subscriptionEndsAt: new Date(now.getTime() + 40 * hour),
      distributionAt: new Date(now.getTime() + 7 * day),
      status: 'active',
    },
    {
      slug: 'flux-network',
      tokenSymbol: 'FLUX',
      tokenName: 'FluxNetwork',
      description: 'Decentralized execution network for cross-chain AI and compute workloads.',
      salePrice: 0.12,
      listingPrice: 0.18,
      totalRaiseTarget: 3_000_000,
      hardCap: 3_000_000,
      softCap: 1_200_000,
      totalAllocation: 25_000_000,
      minSubscription: 100,
      maxSubscription: 12_500,
      requiredVipLevel: 1,
      requiredKycLevel: 1,
      requiredHoldCurrency: 'BGB',
      requiredHoldAmount: 100,
      bannerColor: '#8b5cf6',
      subscriptionStartsAt: new Date(now.getTime() + 3 * day),
      subscriptionEndsAt: new Date(now.getTime() + 6 * day),
      distributionAt: new Date(now.getTime() + 12 * day),
      status: 'upcoming',
    },
    {
      slug: 'ordi-chain',
      tokenSymbol: 'ORDI',
      tokenName: 'OrdiChain',
      description: 'Bitcoin-native settlement network for high-throughput asset issuance.',
      salePrice: 0.45,
      listingPrice: 1.98,
      totalRaiseTarget: 4_200_000,
      hardCap: 4_200_000,
      softCap: 2_000_000,
      totalAllocation: 9_333_333,
      minSubscription: 100,
      maxSubscription: 8_000,
      requiredVipLevel: 0,
      requiredKycLevel: 1,
      requiredHoldCurrency: 'BGB',
      requiredHoldAmount: 100,
      bannerColor: '#f97316',
      subscriptionStartsAt: new Date(now.getTime() - 45 * day),
      subscriptionEndsAt: new Date(now.getTime() - 40 * day),
      distributionAt: new Date(now.getTime() - 32 * day),
      status: 'distributed',
    },
  ];
}

function projectPhase(project: {
  status: string;
  subscriptionStartsAt: Date;
  subscriptionEndsAt: Date;
  distributionAt: Date | null;
}) {
  const now = new Date();

  if (project.status === 'distributed' || (project.distributionAt && project.distributionAt <= now)) {
    return 'ended';
  }
  if (project.subscriptionStartsAt > now) return 'upcoming';
  if (project.subscriptionEndsAt >= now) return 'active';
  return 'ended';
}

function formatEligibility(project: {
  requiredVipLevel: number;
  requiredKycLevel: number;
  requiredHoldCurrency: string | null;
  requiredHoldAmount: any;
}) {
  const parts = [`KYC Level ${project.requiredKycLevel}+`];
  if (project.requiredVipLevel > 0) {
    parts.push(`VIP ${project.requiredVipLevel}+`);
  }
  if (project.requiredHoldCurrency && toNumber(project.requiredHoldAmount) > 0) {
    parts.push(`Hold ${toNumber(project.requiredHoldAmount)} ${project.requiredHoldCurrency}`);
  }
  return parts.join(' · ');
}

function mapProject(project: any, userSubscriptionAmount = 0) {
  const raised = toNumber(project.raisedAmount);
  const hardCap = toNumber(project.hardCap);
  const salePrice = toNumber(project.salePrice);
  const allocation = toNumber(project.totalAllocation);

  return {
    id: project.id,
    slug: project.slug,
    token: project.tokenSymbol,
    name: project.tokenName,
    description: project.description,
    salePrice: salePrice.toFixed(4),
    totalRaise: formatUsd(toNumber(project.totalRaiseTarget), 0),
    progress: hardCap > 0 ? Math.min(Math.round((raised / hardCap) * 100), 100) : 0,
    hardCap: formatUsd(hardCap, 0),
    softCap: formatUsd(toNumber(project.softCap), 0),
    allocation: `${formatToken(allocation)} ${project.tokenSymbol}`,
    listingPrice: project.listingPrice ? toNumber(project.listingPrice).toFixed(4) : null,
    startsAt: project.subscriptionStartsAt,
    endsAt: project.subscriptionEndsAt,
    distributionAt: project.distributionAt,
    minSubscription: toNumber(project.minSubscription).toFixed(2),
    maxSubscription: toNumber(project.maxSubscription).toFixed(2),
    eligibility: formatEligibility(project),
    bannerColor: project.bannerColor || '#f0b90b',
    userSubscriptionAmount: userSubscriptionAmount.toFixed(2),
    raisedAmount: raised.toFixed(2),
  };
}

async function ensureSeedProjects() {
  const defaults = buildDefaultProjects();

  await Promise.all(defaults.map((project) =>
    prisma.launchpadProject.upsert({
      where: { slug: project.slug },
      create: project,
      update: {
        tokenSymbol: project.tokenSymbol,
        tokenName: project.tokenName,
        description: project.description,
        salePrice: project.salePrice,
        listingPrice: project.listingPrice,
        totalRaiseTarget: project.totalRaiseTarget,
        hardCap: project.hardCap,
        softCap: project.softCap,
        totalAllocation: project.totalAllocation,
        minSubscription: project.minSubscription,
        maxSubscription: project.maxSubscription,
        requiredVipLevel: project.requiredVipLevel,
        requiredKycLevel: project.requiredKycLevel,
        requiredHoldCurrency: project.requiredHoldCurrency,
        requiredHoldAmount: project.requiredHoldAmount,
        bannerColor: project.bannerColor,
        subscriptionStartsAt: project.subscriptionStartsAt,
        subscriptionEndsAt: project.subscriptionEndsAt,
        distributionAt: project.distributionAt,
        status: project.status,
      },
    }),
  ));
}

async function getUserHoldBalance(userId: string, currency?: string | null) {
  if (!currency) return 0;

  const aggregate = await prisma.walletAccount.aggregate({
    where: { userId, currency },
    _sum: { balance: true },
  });

  return toNumber(aggregate._sum.balance);
}

export async function listLaunchpadProjects(userId: string) {
  await ensureSeedProjects();

  const [projects, subscriptions, wallet] = await Promise.all([
    prisma.launchpadProject.findMany({
      include: {
        subscriptions: {
          where: { userId },
          select: { amount: true },
        },
      },
      orderBy: { subscriptionStartsAt: 'asc' },
    }),
    prisma.launchpadSubscription.findMany({
      where: { userId },
      include: { project: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    prisma.walletAccount.findFirst({
      where: { userId, currency: 'USDT' },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const active: any[] = [];
  const upcoming: any[] = [];
  const ended: any[] = [];

  for (const project of projects) {
    const subAmount = project.subscriptions.reduce((sum, item) => sum + toNumber(item.amount), 0);
    const mapped = mapProject(project, subAmount);
    const phase = projectPhase(project);

    if (phase === 'active') active.push(mapped);
    else if (phase === 'upcoming') upcoming.push(mapped);
    else {
      const roi = project.listingPrice && toNumber(project.salePrice) > 0
        ? (((toNumber(project.listingPrice) - toNumber(project.salePrice)) / toNumber(project.salePrice)) * 100)
        : 0;
      ended.push({
        id: mapped.id,
        token: mapped.token,
        name: mapped.name,
        finalPrice: mapped.listingPrice ? `$${mapped.listingPrice}` : '-',
        roi: `${roi >= 0 ? '+' : ''}${roi.toFixed(0)}%`,
        totalRaised: formatUsd(toNumber(project.raisedAmount), 0),
        endedAt: project.subscriptionEndsAt,
      });
    }
  }

  const heroRaised = projects.reduce((sum, project) => sum + toNumber(project.raisedAmount), 0);

  return {
    heroStats: {
      projectsLaunched: ended.length,
      totalRaised: formatUsd(heroRaised, 0),
      activeProjects: active.length,
      availableBalance: (wallet ? toNumber(wallet.balance) - toNumber(wallet.frozen) : 0).toFixed(2),
    },
    active,
    upcoming,
    ended,
    mySubscriptions: subscriptions.map((subscription) => {
      const salePrice = toNumber(subscription.project.salePrice);
      const listingPrice = toNumber(subscription.project.listingPrice);
      const amount = toNumber(subscription.amount);
      const allocation = salePrice > 0 ? amount / salePrice : 0;
      const projectedValue = listingPrice > 0 ? allocation * listingPrice : 0;
      const profit = projectedValue - amount;
      const phase = projectPhase(subscription.project);
      const status = phase === 'ended' && listingPrice > 0
        ? 'distributed'
        : subscription.status;

      return {
        id: subscription.id,
        token: subscription.project.tokenSymbol,
        amount: `${amount.toFixed(2)} USDT`,
        status,
        projectName: subscription.project.tokenName,
        tokenAllocation: allocation.toFixed(2),
        profit: `${profit >= 0 ? '+' : '-'}${formatUsd(Math.abs(profit), 2)}`,
      };
    }),
  };
}

export async function subscribeLaunchpadProject(userId: string, projectId: string, amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Amount must be a positive number');
  }

  await ensureSeedProjects();
  const vipMetrics = await syncUserVipLevel(userId);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { kycLevel: true },
  });

  if (!user) throw new Error('User not found');

  const project = await prisma.launchpadProject.findUnique({
    where: { id: projectId },
  });

  if (!project) throw new Error('Launchpad project not found');
  if (projectPhase(project) !== 'active') {
    throw new Error('Project is not accepting subscriptions right now');
  }
  if (amount < toNumber(project.minSubscription)) {
    throw new Error(`Minimum subscription is ${toNumber(project.minSubscription).toFixed(2)} USDT`);
  }
  if (amount > toNumber(project.maxSubscription)) {
    throw new Error(`Maximum subscription is ${toNumber(project.maxSubscription).toFixed(2)} USDT`);
  }
  if (user.kycLevel < project.requiredKycLevel) {
    throw new Error(`KYC level ${project.requiredKycLevel}+ is required`);
  }
  if (vipMetrics.level < project.requiredVipLevel) {
    throw new Error(`VIP ${project.requiredVipLevel}+ is required`);
  }

  const heldAmount = await getUserHoldBalance(userId, project.requiredHoldCurrency);
  if (project.requiredHoldCurrency && toNumber(project.requiredHoldAmount) > heldAmount) {
    throw new Error(`Hold at least ${toNumber(project.requiredHoldAmount).toFixed(2)} ${project.requiredHoldCurrency} to participate`);
  }

  const wallet = await prisma.walletAccount.findFirst({
    where: { userId, currency: 'USDT' },
    orderBy: { createdAt: 'asc' },
  });

  if (!wallet) throw new Error('USDT wallet not found');

  const result = await prisma.$transaction(async (tx) => {
    const freshWallet = await tx.walletAccount.findUnique({
      where: { id: wallet.id },
    });
    const freshProject = await tx.launchpadProject.findUnique({
      where: { id: project.id },
    });

    if (!freshWallet || !freshProject) {
      throw new Error('Launchpad state unavailable');
    }

    const available = toNumber(freshWallet.balance) - toNumber(freshWallet.frozen);
    if (available < amount) {
      throw new Error('Insufficient balance');
    }

    const existing = await tx.launchpadSubscription.findUnique({
      where: {
        projectId_userId: {
          projectId: project.id,
          userId,
        },
      },
    });

    const existingAmount = existing ? toNumber(existing.amount) : 0;
    if (existingAmount + amount > toNumber(freshProject.maxSubscription)) {
      throw new Error(`Per-user cap is ${toNumber(freshProject.maxSubscription).toFixed(2)} USDT`);
    }

    const nextRaised = toNumber(freshProject.raisedAmount) + amount;
    if (nextRaised > toNumber(freshProject.hardCap)) {
      throw new Error('Project hard cap reached');
    }

    const tokenAllocation = (existingAmount + amount) / toNumber(freshProject.salePrice);
    const before = toNumber(freshWallet.balance);

    const subscription = existing
      ? await tx.launchpadSubscription.update({
          where: { id: existing.id },
          data: {
            amount: { increment: amount },
            tokenAllocation,
          },
          include: { project: true },
        })
      : await tx.launchpadSubscription.create({
          data: {
            projectId: freshProject.id,
            userId,
            walletAccountId: freshWallet.id,
            amount,
            tokenAllocation,
          },
          include: { project: true },
        });

    await tx.walletAccount.update({
      where: { id: freshWallet.id },
      data: { balance: { decrement: amount } },
    });

    await tx.launchpadProject.update({
      where: { id: freshProject.id },
      data: { raisedAmount: { increment: amount } },
    });

    await tx.ledgerEntry.create({
      data: {
        userId,
        currency: 'USDT',
        type: 'launchpad_subscription',
        amount: -amount,
        balanceBefore: before,
        balanceAfter: before - amount,
        refType: 'launchpad_subscription',
        refId: subscription.id,
        note: `Launchpad subscription for ${freshProject.tokenSymbol}`,
      },
    });

    return subscription;
  });

  return {
    id: result.id,
    token: result.project.tokenSymbol,
    projectName: result.project.tokenName,
    amount: toNumber(result.amount).toFixed(2),
    tokenAllocation: toNumber(result.tokenAllocation).toFixed(2),
    status: result.status,
  };
}
