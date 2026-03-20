import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import prisma from '../config/database';
import {
  engine,
  OrderSide, OrderType, OrderStatus,
} from '../services/matching.engine';
import { copyOrderToFollowers } from '../services/copy.service';
import { OrderPlacementError, placeSpotOrder } from '../services/order.service';
import { safeLogAuditEvent } from '../services/audit.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── POST /orders — place new order ──────────────────────────────────────────

export const placeOrderValidation = [
  body('symbol').isString().toUpperCase().notEmpty(),
  body('side').isIn([0, 1]).withMessage('side: 0=BUY 1=SELL'),
  body('type').isIn([0, 1]).withMessage('type: 0=LIMIT 1=MARKET'),
  body('qty').isFloat({ min: 0.0001 }).withMessage('qty must be positive'),
  body('price').if(body('type').equals('0')).isFloat({ min: 0 }).withMessage('price required for LIMIT'),
  body('tif').optional().isIn([0, 1, 2]),
  body('clientOrderId').optional().isString().trim().isLength({ max: 64 }),
];

export async function placeOrder(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId = uid(req);
    const { symbol, side, type, qty, price, tif = 0, clientOrderId } = req.body;
    const result = await placeSpotOrder({
      userId,
      symbol,
      side,
      type,
      qty: Number(qty),
      price: price !== undefined ? Number(price) : undefined,
      tif: Number(tif),
      clientOrderId,
    });

    copyOrderToFollowers({
      traderId: userId,
      masterOrderId: result.orderId,
      symbol,
      side,
      type,
      qty: Number(qty),
      price: price !== undefined ? Number(price) : undefined,
      tif: Number(tif),
    }).catch((error) => {
      console.error('copyOrderToFollowers error:', error);
    });

    await safeLogAuditEvent({
      req,
      category: 'order',
      action: 'spot_order_placed',
      targetUserId: userId,
      entityType: 'order',
      entityId: result.orderId,
      metadata: {
        symbol,
        side,
        type,
        qty: Number(qty),
        price: price !== undefined ? Number(price) : null,
        tif: Number(tif),
        status: result.status,
        execQty: result.execQty,
        avgPrice: result.avgPrice,
        clientOrderId: clientOrderId ?? null,
      },
    });

    res.status(201).json({
      success: true,
      data: {
        orderId: result.orderId,
        symbol,
        side,
        type,
        qty,
        price: price ?? null,
        execQty: result.execQty,
        avgPrice: result.avgPrice,
        status: result.status,
        statusLabel: Object.keys(OrderStatus).find(k => (OrderStatus as any)[k] === result.status),
      },
    });
  } catch (err) {
    if (err instanceof OrderPlacementError) {
      res.status(err.status).json({ success: false, code: err.code, message: err.message });
      return;
    }
    next(err);
  }
}

// ─── DELETE /orders/:id — cancel ─────────────────────────────────────────────

export async function cancelOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;

    const order = await prisma.order.findFirst({ where: { id, userId } });
    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }
    if (order.status === OrderStatus.FILLED || order.status === OrderStatus.CANCELLED) {
      res.status(400).json({ success: false, message: 'Order already finalised' });
      return;
    }

    // Remove from in-memory order book
    engine.cancelOrder(order.symbol, id, order.side);

    // Calculate remaining unfilled quantity to unfreeze
    const remainingQty = Number(order.origQty) - Number(order.executedQty);

    // Unfreeze the funds that were reserved for this order
    if (remainingQty > 0 && order.type === OrderType.LIMIT) {
      const currency = order.side === OrderSide.BUY
        ? 'USDT'
        : order.symbol.replace('USDT', '');

      const freezeAmt = order.side === OrderSide.BUY
        ? remainingQty * Number(order.price ?? 0)
        : remainingQty;

      if (freezeAmt > 0) {
        const wallet = await prisma.walletAccount.findFirst({ where: { userId, currency } });
        if (wallet) {
          const unfreezeAmt = Math.min(freezeAmt, Number(wallet.frozen));
          if (unfreezeAmt > 0) {
            await prisma.walletAccount.update({
              where: { id: wallet.id },
              data: { frozen: { decrement: unfreezeAmt } },
            });
          }
        }
      }
    }

    await prisma.order.update({ where: { id }, data: { status: OrderStatus.CANCELLED } });

    await safeLogAuditEvent({
      req,
      category: 'order',
      action: 'spot_order_cancelled',
      targetUserId: userId,
      entityType: 'order',
      entityId: order.id,
      metadata: {
        symbol: order.symbol,
        side: order.side,
        type: order.type,
        origQty: order.origQty,
        executedQty: order.executedQty,
        remainingQty,
      },
    });

    res.json({ success: true, message: 'Order cancelled' });
  } catch (err) { next(err); }
}

// ─── GET /orders — open orders ────────────────────────────────────────────────

export async function getOpenOrders(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const symbol = (req.query.symbol as string)?.toUpperCase();

    const orders = await prisma.order.findMany({
      where: {
        userId,
        status: { in: [OrderStatus.OPEN, OrderStatus.PARTIAL] },
        ...(symbol ? { symbol } : {}),
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ success: true, data: orders });
  } catch (err) { next(err); }
}

// ─── GET /orders/history ──────────────────────────────────────────────────────

export async function getOrderHistory(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const symbol = (req.query.symbol as string)?.toUpperCase();
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const where = { userId, ...(symbol ? { symbol } : {}) };
    const [items, total] = await Promise.all([
      prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      prisma.order.count({ where }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

// ─── GET /orders/trades ───────────────────────────────────────────────────────

export async function getMyTrades(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const symbol = (req.query.symbol as string)?.toUpperCase();
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const where = { userId, ...(symbol ? { symbol } : {}) };
    const [items, total] = await Promise.all([
      prisma.fill.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit }),
      prisma.fill.count({ where }),
    ]);

    res.json({ success: true, items, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}
