import prisma from '../config/database';
import { getTicker } from './market.service';
import { createNotification } from './notification.service';

const POLL_MS = 15_000;
let workerStarted = false;

function normalizeSymbol(symbol: string) {
  return symbol.trim().toUpperCase();
}

function normalizeDirection(direction: string) {
  return direction.trim().toLowerCase();
}

function didCross(direction: string, lastPrice: number | null, currentPrice: number, targetPrice: number) {
  if (direction === 'above') {
    return (lastPrice === null || lastPrice < targetPrice) && currentPrice >= targetPrice;
  }
  return (lastPrice === null || lastPrice > targetPrice) && currentPrice <= targetPrice;
}

export async function listPriceAlerts(userId: string) {
  return prisma.priceAlert.findMany({
    where: { userId },
    orderBy: [{ enabled: 'desc' }, { createdAt: 'desc' }],
  });
}

export async function createPriceAlert(userId: string, input: {
  symbol: string;
  direction: string;
  targetPrice: number;
  repeat?: boolean;
  notifPush?: boolean;
  notifEmail?: boolean;
  notifSms?: boolean;
}) {
  const symbol = normalizeSymbol(input.symbol);
  const direction = normalizeDirection(input.direction);
  const ticker = await getTicker(symbol);
  const lastKnownPrice = ticker ? parseFloat(ticker.lastPrice) : null;

  return prisma.priceAlert.create({
    data: {
      userId,
      symbol,
      direction,
      targetPrice: input.targetPrice,
      lastKnownPrice,
      repeat: !!input.repeat,
      notifPush: input.notifPush ?? true,
      notifEmail: !!input.notifEmail,
      notifSms: !!input.notifSms,
      enabled: true,
      status: 'active',
    },
  });
}

export async function updatePriceAlert(
  userId: string,
  alertId: string,
  input: Partial<{
    symbol: string;
    direction: string;
    targetPrice: number;
    enabled: boolean;
    repeat: boolean;
    notifPush: boolean;
    notifEmail: boolean;
    notifSms: boolean;
  }>
) {
  const existing = await prisma.priceAlert.findFirst({
    where: { id: alertId, userId },
  });
  if (!existing) {
    throw new Error('PRICE_ALERT_NOT_FOUND');
  }

  const nextSymbol = input.symbol ? normalizeSymbol(input.symbol) : existing.symbol;
  const nextDirection = input.direction ? normalizeDirection(input.direction) : existing.direction;
  const nextTarget = input.targetPrice ?? Number(existing.targetPrice);

  return prisma.priceAlert.update({
    where: { id: alertId },
    data: {
      symbol: nextSymbol,
      direction: nextDirection,
      targetPrice: nextTarget,
      enabled: input.enabled ?? existing.enabled,
      repeat: input.repeat ?? existing.repeat,
      notifPush: input.notifPush ?? existing.notifPush,
      notifEmail: input.notifEmail ?? existing.notifEmail,
      notifSms: input.notifSms ?? existing.notifSms,
      status: (input.enabled ?? existing.enabled) ? 'active' : existing.status,
      triggerPrice: null,
    },
  });
}

export async function deletePriceAlert(userId: string, alertId: string) {
  const existing = await prisma.priceAlert.findFirst({
    where: { id: alertId, userId },
    select: { id: true },
  });
  if (!existing) {
    throw new Error('PRICE_ALERT_NOT_FOUND');
  }
  await prisma.priceAlert.delete({ where: { id: alertId } });
}

async function processAlerts() {
  const alerts = await prisma.priceAlert.findMany({
    where: { enabled: true },
    orderBy: { createdAt: 'asc' },
  });

  if (alerts.length === 0) {
    return;
  }

  const symbols = [...new Set(alerts.map((alert) => alert.symbol))];
  const tickers = new Map<string, number>();

  await Promise.all(symbols.map(async (symbol) => {
    const ticker = await getTicker(symbol);
    if (ticker) {
      tickers.set(symbol, parseFloat(ticker.lastPrice));
    }
  }));

  for (const alert of alerts) {
    const currentPrice = tickers.get(alert.symbol);
    if (!currentPrice || Number.isNaN(currentPrice)) {
      continue;
    }

    const lastKnownPrice = alert.lastKnownPrice === null ? null : Number(alert.lastKnownPrice);
    const targetPrice = Number(alert.targetPrice);
    const crossed = didCross(alert.direction, lastKnownPrice, currentPrice, targetPrice);

    if (!crossed) {
      await prisma.priceAlert.update({
        where: { id: alert.id },
        data: { lastKnownPrice: currentPrice },
      });
      continue;
    }

    const title = `Price Alert: ${alert.symbol}`;
    const message =
      alert.direction === 'above'
        ? `${alert.symbol} has moved above ${targetPrice.toFixed(4)} and is now trading at ${currentPrice.toFixed(4)}.`
        : `${alert.symbol} has moved below ${targetPrice.toFixed(4)} and is now trading at ${currentPrice.toFixed(4)}.`;

    await createNotification({
      userId: alert.userId,
      type: 'price_alert',
      title,
      message,
      data: {
        alertId: alert.id,
        symbol: alert.symbol,
        direction: alert.direction,
        targetPrice,
        currentPrice,
      },
      push: alert.notifPush,
    });

    await prisma.priceAlert.update({
      where: { id: alert.id },
      data: {
        lastKnownPrice: currentPrice,
        triggerPrice: currentPrice,
        triggeredAt: new Date(),
        status: alert.repeat ? 'active' : 'triggered',
        enabled: alert.repeat ? true : false,
      },
    });
  }
}

export function startPriceAlertWorker() {
  if (workerStarted) return;
  workerStarted = true;
  console.log('🔔 Price alert worker started');
  processAlerts().catch((err) => console.error('Price alert bootstrap error:', err));
  setInterval(() => {
    processAlerts().catch((err) => console.error('Price alert worker error:', err));
  }, POLL_MS);
}
