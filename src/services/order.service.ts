import { v4 as uuidv4 } from 'uuid';
import prisma from '../config/database';
import { getTicker } from './market.service';
import {
  engine,
  OrderSide,
  OrderStatus,
  OrderTIF,
  OrderType,
} from './matching.engine';

const FEE_RATE_TAKER = 0.001;

export class OrderPlacementError extends Error {
  code: string;
  status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export type PlaceSpotOrderInput = {
  userId: string;
  symbol: string;
  side: number;
  type: number;
  qty: number;
  price?: number;
  tif?: number;
  clientOrderId?: string;
};

export type PlaceSpotOrderResult = {
  orderId: string;
  symbol: string;
  side: number;
  type: number;
  qty: number;
  price: number | null;
  execQty: number;
  avgPrice: number;
  status: number;
};

async function estimateBuyPrice(symbol: string, explicitPrice?: number) {
  if (explicitPrice && explicitPrice > 0) return explicitPrice;
  const ticker = await getTicker(symbol);
  const lastPrice = ticker ? parseFloat(ticker.lastPrice) : 0;
  if (lastPrice > 0) return lastPrice;
  throw new OrderPlacementError('PRICE_UNAVAILABLE', `No market price available for ${symbol}`, 409);
}

export async function placeSpotOrder({
  userId,
  symbol,
  side,
  type,
  qty,
  price,
  tif = OrderTIF.GTC,
  clientOrderId,
}: PlaceSpotOrderInput): Promise<PlaceSpotOrderResult> {
  const currency = side === OrderSide.BUY ? 'USDT' : symbol.replace('USDT', '');
  const referencePrice = side === OrderSide.BUY ? await estimateBuyPrice(symbol, price) : 1;
  const requiredAmt = side === OrderSide.BUY ? referencePrice * qty : qty;

  const wallet = await prisma.walletAccount.findFirst({
    where: { userId, currency },
  });
  const available = wallet ? Number(wallet.balance) - Number(wallet.frozen) : 0;

  if (available < requiredAmt) {
    throw new OrderPlacementError('INSUFFICIENT_BALANCE', `Need ${requiredAmt} ${currency}`);
  }

  const orderId = uuidv4();

  await prisma.order.create({
    data: {
      id: orderId,
      clientOrderId,
      userId,
      symbol,
      marketType: 0,
      side,
      type,
      timeInForce: tif,
      price: type === OrderType.LIMIT ? price : null,
      origQty: qty,
      executedQty: 0,
      status: OrderStatus.OPEN,
      feeRate: FEE_RATE_TAKER,
      feeCurrency: 'USDT',
    },
  });

  if (wallet && type === OrderType.LIMIT) {
    await prisma.walletAccount.update({
      where: { id: wallet.id },
      data: { frozen: { increment: requiredAmt } },
    });
  }

  const result = await engine.placeOrder({
    orderId,
    userId,
    symbol,
    side,
    type,
    price: type === OrderType.LIMIT ? Number(price) : undefined,
    qty: Number(qty),
    tif,
    feeRate: FEE_RATE_TAKER,
  });

  await prisma.order.update({
    where: { id: orderId },
    data: {
      executedQty: result.execQty,
      status: result.status,
      feeAmount: result.execQty * result.avgPrice * FEE_RATE_TAKER,
    },
  });

  return {
    orderId,
    symbol,
    side,
    type,
    qty,
    price: price ?? null,
    execQty: result.execQty,
    avgPrice: result.avgPrice,
    status: result.status,
  };
}
