import prisma from '../config/database';
import { getTicker } from './market.service';

type LeaderboardSort = 'roi' | 'pnl' | 'volume';

function toNumber(value: unknown) {
  const parsed = typeof value === 'number' ? value : parseFloat(String(value ?? 0));
  return Number.isFinite(parsed) ? parsed : 0;
}

function maskEmail(email: string) {
  return email.replace(/(.{2}).*(@.*)/, '$1***$2');
}

function defaultNickname(email: string) {
  return maskEmail(email).replace('@', ' · ');
}

function tradeDirection(side: number) {
  return side === 0 ? 1 : -1;
}

function computeDirectionalPnl(side: number, entryPrice: number, currentPrice: number, qty: number) {
  if (entryPrice <= 0 || currentPrice <= 0 || qty <= 0) {
    return { pnl: 0, notional: 0 };
  }

  const notional = entryPrice * qty;
  const pnl = (currentPrice - entryPrice) * qty * tradeDirection(side);

  return { pnl, notional };
}

async function getLivePrice(symbol: string, fallback = 0) {
  const ticker = await getTicker(symbol);
  return ticker ? toNumber(ticker.lastPrice) : fallback;
}

function buildDefaultCompetitions(now = new Date()) {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;

  return [
    {
      slug: 'bitegit-championship-q1',
      name: 'Bitegit Trading Championship',
      description: 'Trade spot markets, grow ROI, and compete for the biggest prize pool on BitEgit.',
      marketScope: 'spot',
      prizePool: 500_000,
      rewardCurrency: 'USDT',
      status: 'active',
      startsAt: new Date(now.getTime() - 7 * day),
      endsAt: new Date(now.getTime() + 14 * day),
      bannerTitle: 'Quarterly flagship contest',
      rules: [
        'Only spot fills executed during the event window count.',
        'Leaderboard sorts by ROI, with PnL and volume as secondary metrics.',
        'Users must join once before their trades appear on the ranked board.',
      ],
    },
    {
      slug: 'rookie-rush',
      name: 'Rookie Rush',
      description: 'A lower-barrier leaderboard for new accounts and smaller balances.',
      marketScope: 'spot',
      prizePool: 50_000,
      rewardCurrency: 'USDT',
      status: 'upcoming',
      startsAt: new Date(now.getTime() + 5 * day),
      endsAt: new Date(now.getTime() + 12 * day),
      bannerTitle: 'New trader sprint',
      rules: [
        'Open to all verified users.',
        'Scores reset at the start of the event.',
        'Top 100 traders share the pool.',
      ],
    },
    {
      slug: 'winter-showdown',
      name: 'Winter Showdown',
      description: 'Previous seasonal event archive with historical ROI performance.',
      marketScope: 'spot',
      prizePool: 150_000,
      rewardCurrency: 'USDT',
      status: 'ended',
      startsAt: new Date(now.getTime() - 45 * day),
      endsAt: new Date(now.getTime() - 30 * day),
      bannerTitle: 'Completed event',
      rules: [
        'Historical rankings are preserved for transparency.',
      ],
    },
  ];
}

function competitionPhase(competition: { startsAt: Date; endsAt: Date; status: string }) {
  const now = new Date();
  if (competition.status === 'ended' || competition.endsAt < now) return 'ended';
  if (competition.startsAt > now) return 'upcoming';
  return 'active';
}

async function ensureSeedCompetitions() {
  const defaults = buildDefaultCompetitions();

  await Promise.all(defaults.map((competition) =>
    prisma.tradingCompetition.upsert({
      where: { slug: competition.slug },
      create: competition,
      update: {
        name: competition.name,
        description: competition.description,
        marketScope: competition.marketScope,
        prizePool: competition.prizePool,
        rewardCurrency: competition.rewardCurrency,
        status: competition.status,
        startsAt: competition.startsAt,
        endsAt: competition.endsAt,
        bannerTitle: competition.bannerTitle,
        rules: competition.rules,
      },
    }),
  ));
}

async function ensureSeedEntries(competitionId: string) {
  const count = await prisma.competitionEntry.count({ where: { competitionId } });
  if (count > 0) return;

  const candidates = await prisma.user.findMany({
    where: {
      role: 'user',
      fills: { some: {} },
    },
    select: { id: true, email: true },
    take: 20,
  });

  await Promise.all(candidates.map((user) =>
    prisma.competitionEntry.create({
      data: {
        competitionId,
        userId: user.id,
        nickname: defaultNickname(user.email),
      },
    }).catch(() => null),
  ));
}

async function buildParticipantMetrics(userId: string, startsAt: Date, endsAt: Date) {
  const fills = await prisma.fill.findMany({
    where: {
      userId,
      createdAt: {
        gte: startsAt,
        lte: endsAt,
      },
    },
    orderBy: { createdAt: 'desc' },
    take: 300,
  });

  const volume = fills.reduce((sum, fill) => sum + toNumber(fill.quoteQty), 0);
  const symbols = [...new Set(fills.map((fill) => fill.symbol))];
  const livePrices = new Map(
    await Promise.all(symbols.map(async (symbol) => [symbol, await getLivePrice(symbol)] as const)),
  );

  let totalPnl = 0;
  let totalNotional = 0;

  for (const fill of fills) {
    const performance = computeDirectionalPnl(
      fill.side,
      toNumber(fill.price),
      livePrices.get(fill.symbol) || toNumber(fill.price),
      toNumber(fill.qty),
    );

    totalPnl += performance.pnl;
    totalNotional += performance.notional;
  }

  return {
    volume,
    pnl: totalPnl,
    roi: totalNotional > 0 ? (totalPnl / totalNotional) * 100 : 0,
    trades: fills.length,
  };
}

async function buildLeaderboard(competitionId: string, sort: LeaderboardSort, currentUserId?: string) {
  const competition = await prisma.tradingCompetition.findUnique({
    where: { id: competitionId },
    include: {
      entries: {
        include: {
          user: {
            select: {
              id: true,
              email: true,
              copyTraderProfile: { select: { displayName: true, avatarUrl: true } },
            },
          },
        },
        orderBy: { joinedAt: 'asc' },
      },
    },
  });

  if (!competition) throw new Error('Competition not found');

  const scoringEnd = competition.endsAt > new Date() ? new Date() : competition.endsAt;

  const rows = await Promise.all(competition.entries.map(async (entry) => {
    const metrics = await buildParticipantMetrics(entry.userId, competition.startsAt, scoringEnd);

    return {
      competitionId: competition.id,
      userId: entry.userId,
      nickname: entry.nickname || entry.user.copyTraderProfile?.displayName || defaultNickname(entry.user.email),
      avatarUrl: entry.user.copyTraderProfile?.avatarUrl || null,
      roi: Number(metrics.roi.toFixed(2)),
      pnl: Number(metrics.pnl.toFixed(2)),
      volume: Number(metrics.volume.toFixed(2)),
      trades: metrics.trades,
      joinedAt: entry.joinedAt,
    };
  }));

  const sorted = rows.sort((left, right) => {
    if (sort === 'pnl') return right.pnl - left.pnl || right.volume - left.volume;
    if (sort === 'volume') return right.volume - left.volume || right.roi - left.roi;
    return right.roi - left.roi || right.pnl - left.pnl;
  }).map((row, index) => ({
    ...row,
    rank: index + 1,
  }));

  const myEntry = currentUserId ? sorted.find((row) => row.userId === currentUserId) || null : null;

  return {
    competition: {
      id: competition.id,
      name: competition.name,
      description: competition.description,
      prizePool: toNumber(competition.prizePool).toFixed(0),
      rewardCurrency: competition.rewardCurrency,
      startsAt: competition.startsAt,
      endsAt: competition.endsAt,
      status: competitionPhase(competition),
      rules: competition.rules,
      participants: competition.entries.length,
      bannerTitle: competition.bannerTitle,
    },
    leaderboard: sorted,
    myEntry,
  };
}

export async function getCompetitionHub(currentUserId: string, sort: LeaderboardSort = 'roi') {
  await ensureSeedCompetitions();

  const competitions = await prisma.tradingCompetition.findMany({
    include: {
      _count: {
        select: { entries: true },
      },
    },
    orderBy: { startsAt: 'asc' },
  });

  const activeCompetition = competitions.find((item) => competitionPhase(item) === 'active') || competitions[0] || null;

  if (activeCompetition) {
    await ensureSeedEntries(activeCompetition.id);
  }

  const leaderboardPayload = activeCompetition
    ? await buildLeaderboard(activeCompetition.id, sort, currentUserId)
    : { competition: null, leaderboard: [], myEntry: null };

  const myJoinedCompetitions = await prisma.competitionEntry.findMany({
    where: { userId: currentUserId },
    select: { competitionId: true },
  });

  const joinedSet = new Set(myJoinedCompetitions.map((item) => item.competitionId));

  return {
    activeCompetition: leaderboardPayload.competition,
    leaderboard: leaderboardPayload.leaderboard,
    myEntry: leaderboardPayload.myEntry,
    competitions: competitions.map((competition) => ({
      id: competition.id,
      name: competition.name,
      description: competition.description,
      status: competitionPhase(competition),
      prizePool: toNumber(competition.prizePool).toFixed(0),
      rewardCurrency: competition.rewardCurrency,
      startsAt: competition.startsAt,
      endsAt: competition.endsAt,
      participants: competition._count.entries,
      joined: joinedSet.has(competition.id),
    })),
  };
}

export async function joinCompetition(userId: string, competitionId: string) {
  await ensureSeedCompetitions();

  const competition = await prisma.tradingCompetition.findUnique({
    where: { id: competitionId },
  });

  if (!competition) throw new Error('Competition not found');
  if (competitionPhase(competition) === 'ended') {
    throw new Error('Competition has already ended');
  }

  const existing = await prisma.competitionEntry.findUnique({
    where: {
      competitionId_userId: {
        competitionId,
        userId,
      },
    },
  });

  if (existing) {
    return { joined: true, alreadyJoined: true, competitionId };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });

  if (!user) throw new Error('User not found');

  await prisma.competitionEntry.create({
    data: {
      competitionId,
      userId,
      nickname: defaultNickname(user.email),
    },
  });

  return { joined: true, alreadyJoined: false, competitionId };
}
