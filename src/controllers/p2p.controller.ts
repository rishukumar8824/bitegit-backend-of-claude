import { Request, Response, NextFunction } from 'express';
import { body, query, validationResult } from 'express-validator';
import prisma from '../config/database';
import { io } from '../server';
import { getMarkPrice } from '../services/market.service';
import { maybeInitializeEscrow, refundEscrow, releaseEscrow } from '../services/p2p-escrow.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function getAvailableBalance(userId: string, currency: string): Promise<number> {
  const w = await prisma.walletAccount.findFirst({ where: { userId, currency } });
  return w ? Number(w.balance) - Number(w.frozen) : 0;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADS
// ═══════════════════════════════════════════════════════════════════════════════

// ─── GET /p2p/ads — browse ads ────────────────────────────────────────────────

export async function listAds(req: Request, res: Response, next: NextFunction) {
  try {
    const type         = (req.query.type as string)?.toUpperCase() || 'SELL'; // default show SELL ads (buyer sees these)
    const currency     = (req.query.currency as string)?.toUpperCase() || 'USDT';
    const fiatCurrency = (req.query.fiat as string)?.toUpperCase() || 'INR';
    const paymentMethod = req.query.payment as string;
    const amount       = parseFloat(req.query.amount as string) || 0;
    const page         = parseInt(req.query.page as string) || 1;
    const limit        = Math.min(parseInt(req.query.limit as string) || 20, 50);

    const where: any = {
      type,
      currency,
      fiatCurrency,
      status: 'active',
      availableAmount: { gt: 0 },
    };

    if (paymentMethod) {
      where.paymentMethods = { has: paymentMethod };
    }

    if (amount > 0) {
      where.minAmount = { lte: amount };
      where.maxAmount = { gte: amount };
    }

    const [ads, total] = await Promise.all([
      prisma.p2pAd.findMany({
        where,
        include: {
          user: { select: { id: true, referralCode: true, kycLevel: true, createdAt: true,
            _count: { select: { p2pBuyOrders: true, p2pSellOrders: true } } } },
        },
        orderBy: type === 'SELL' ? { price: 'asc' } : { price: 'desc' }, // cheapest sell first
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.p2pAd.count({ where }),
    ]);

    // Enrich with live market price reference
    const markPrice = getMarkPrice(`${currency}USDT`) || 0;

    const enriched = ads.map((ad) => ({
      id:              ad.id,
      type:            ad.type,
      currency:        ad.currency,
      fiatCurrency:    ad.fiatCurrency,
      price:           Number(ad.price).toFixed(2),
      minAmount:       Number(ad.minAmount).toFixed(2),
      maxAmount:       Number(ad.maxAmount).toFixed(2),
      availableAmount: Number(ad.availableAmount).toFixed(8),
      paymentMethods:  ad.paymentMethods,
      paymentWindow:   ad.paymentWindow,
      terms:           ad.terms,
      completedOrders: ad.completedOrders,
      pricePremium:    markPrice > 0
        ? ((Number(ad.price) / markPrice - 1) * 100).toFixed(2) + '%'
        : null,
      merchant: {
        id:             ad.user.id,
        kycLevel:       ad.user.kycLevel,
        totalTrades:    (ad.user._count.p2pBuyOrders || 0) + (ad.user._count.p2pSellOrders || 0),
        memberSince:    ad.user.createdAt,
      },
    }));

    res.json({ success: true, items: enriched, total, page, pages: Math.ceil(total / limit), markPrice });
  } catch (err) { next(err); }
}

// ─── POST /p2p/ads — create ad ────────────────────────────────────────────────

export const createAdValidation = [
  body('type').isIn(['BUY', 'SELL']),
  body('currency').isString().toUpperCase().notEmpty(),
  body('fiatCurrency').isString().toUpperCase().notEmpty(),
  body('price').isFloat({ min: 0.01 }),
  body('totalAmount').isFloat({ min: 0.0001 }),
  body('minAmount').isFloat({ min: 0.01 }),
  body('maxAmount').isFloat({ min: 0.01 }),
  body('paymentMethods').isArray({ min: 1 }).withMessage('At least one payment method required'),
  body('paymentWindow').optional().isInt({ min: 5, max: 60 }),
  body('terms').optional().isString().trim().isLength({ max: 500 }),
];

export async function createAd(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId = uid(req);
    const { type, currency, fiatCurrency, price, totalAmount, minAmount, maxAmount,
            paymentMethods, paymentWindow = 15, terms, autoReply } = req.body;

    if (Number(minAmount) > Number(maxAmount)) {
      res.status(400).json({ success: false, code: 'INVALID_RANGE', message: 'minAmount must be <= maxAmount' });
      return;
    }

    // For SELL ads: escrow the crypto immediately
    if (type === 'SELL') {
      const available = await getAvailableBalance(userId, currency);
      if (available < Number(totalAmount)) {
        res.status(400).json({
          success: false,
          code: 'INSUFFICIENT_BALANCE',
          message: `Need ${totalAmount} ${currency}. Available: ${available.toFixed(8)}`,
        });
        return;
      }

      // Freeze the crypto in escrow
      const wallet = await prisma.walletAccount.findFirst({ where: { userId, currency } });
      await prisma.walletAccount.update({
        where: { id: wallet!.id },
        data:  { frozen: { increment: Number(totalAmount) } },
      });
    }

    const ad = await prisma.p2pAd.create({
      data: {
        userId,
        type,
        currency,
        fiatCurrency,
        price,
        totalAmount,
        availableAmount: totalAmount,
        minAmount,
        maxAmount,
        paymentMethods,
        paymentWindow,
        terms:     terms || null,
        autoReply: autoReply || null,
      },
    });

    res.status(201).json({ success: true, data: ad });
  } catch (err) { next(err); }
}

// ─── PATCH /p2p/ads/:id — update/pause/cancel ad ─────────────────────────────

export async function updateAd(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;
    const { status, price, minAmount, maxAmount, paymentWindow, terms } = req.body;

    const ad = await prisma.p2pAd.findFirst({ where: { id, userId } });
    if (!ad) {
      res.status(404).json({ success: false, message: 'Ad not found' });
      return;
    }

    // Can only cancel if no pending orders
    if (status === 'cancelled') {
      const openOrders = await prisma.p2pOrder.count({
        where: { adId: id, status: { in: ['pending', 'paid'] } },
      });
      if (openOrders > 0) {
        res.status(400).json({ success: false, code: 'HAS_OPEN_ORDERS', message: `${openOrders} open orders exist. Cannot cancel.` });
        return;
      }

      // Unfreeze remaining crypto for SELL ads
      if (ad.type === 'SELL') {
        const wallet = await prisma.walletAccount.findFirst({ where: { userId, currency: ad.currency } });
        if (wallet) {
          await prisma.walletAccount.update({
            where: { id: wallet.id },
            data:  { frozen: { decrement: Number(ad.availableAmount) } },
          });
        }
      }
    }

    const updated = await prisma.p2pAd.update({
      where: { id },
      data: {
        ...(status    ? { status }    : {}),
        ...(price     ? { price }     : {}),
        ...(minAmount ? { minAmount } : {}),
        ...(maxAmount ? { maxAmount } : {}),
        ...(paymentWindow ? { paymentWindow } : {}),
        ...(terms !== undefined ? { terms } : {}),
      },
    });

    res.json({ success: true, data: updated });
  } catch (err) { next(err); }
}

// ─── GET /p2p/ads/my — my own ads ────────────────────────────────────────────

export async function getMyAds(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const ads = await prisma.p2pAd.findMany({
      where: { userId },
      include: { _count: { select: { orders: true } } },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: ads });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ORDERS
// ═══════════════════════════════════════════════════════════════════════════════

// ─── POST /p2p/orders — initiate trade ───────────────────────────────────────

export const createOrderValidation = [
  body('adId').isUUID(),
  body('fiatAmount').optional().isFloat({ min: 0.01 }),
  body('amount').optional().isFloat({ min: 0.01 }),
  body('paymentMethod').optional().isString().notEmpty(),
];

export async function createOrder(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const buyerId = uid(req);
    const { adId } = req.body;
    const fiatAmount = Number(req.body.fiatAmount ?? req.body.amount);

    const ad = await prisma.p2pAd.findUnique({ where: { id: adId } });

    if (!ad || ad.status !== 'active') {
      res.status(404).json({ success: false, code: 'AD_NOT_FOUND', message: 'Ad not available' });
      return;
    }

    if (ad.userId === buyerId) {
      res.status(400).json({ success: false, code: 'OWN_AD', message: 'Cannot trade your own ad' });
      return;
    }

    if (!Number.isFinite(fiatAmount) || fiatAmount <= 0) {
      res.status(400).json({ success: false, code: 'INVALID_AMOUNT', message: 'fiatAmount or amount is required' });
      return;
    }

    const paymentMethod = String(req.body.paymentMethod || ad.paymentMethods[0] || '').trim();
    if (!paymentMethod) {
      res.status(400).json({ success: false, code: 'PAYMENT_METHOD_REQUIRED', message: 'Select a payment method for this trade' });
      return;
    }

    if (Number(fiatAmount) < Number(ad.minAmount) || Number(fiatAmount) > Number(ad.maxAmount)) {
      res.status(400).json({
        success: false,
        code: 'AMOUNT_OUT_OF_RANGE',
        message: `Amount must be between ${ad.minAmount} and ${ad.maxAmount} ${ad.fiatCurrency}`,
      });
      return;
    }

    if (!ad.paymentMethods.includes(paymentMethod)) {
      res.status(400).json({ success: false, code: 'INVALID_PAYMENT_METHOD', message: 'Ad does not support this payment method' });
      return;
    }

    const cryptoAmount = Number(fiatAmount) / Number(ad.price);

    if (cryptoAmount > Number(ad.availableAmount)) {
      res.status(400).json({ success: false, code: 'INSUFFICIENT_AD_AMOUNT', message: 'Not enough available in this ad' });
      return;
    }

    // Determine buyer/seller based on ad type
    // If ad.type === 'SELL': ad owner is the SELLER, initiator is BUYER
    // If ad.type === 'BUY':  ad owner is the BUYER,  initiator is SELLER
    const sellerId = ad.type === 'SELL' ? ad.userId : buyerId;
    const actualBuyerId = ad.type === 'SELL' ? buyerId : ad.userId;

    // If initiator is selling (ad.type === 'BUY'), escrow their crypto
    if (ad.type === 'BUY') {
      const available = await getAvailableBalance(buyerId, ad.currency);
      if (available < cryptoAmount) {
        res.status(400).json({
          success: false, code: 'INSUFFICIENT_BALANCE',
          message: `Need ${cryptoAmount.toFixed(8)} ${ad.currency}`,
        });
        return;
      }
      const wallet = await prisma.walletAccount.findFirst({ where: { userId: buyerId, currency: ad.currency } });
      await prisma.walletAccount.update({
        where: { id: wallet!.id },
        data:  { frozen: { increment: cryptoAmount } },
      });
    }

    const paymentDeadline = new Date(Date.now() + ad.paymentWindow * 60 * 1000);

    const order = await prisma.$transaction(async (tx) => {
      // Lock crypto amount in ad
      await tx.p2pAd.update({
        where: { id: adId },
        data: {
          availableAmount: { decrement: cryptoAmount },
          status: Number(ad.availableAmount) - cryptoAmount <= 0 ? 'completed' : 'active',
        },
      });

      return tx.p2pOrder.create({
        data: {
          adId,
          buyerId:  actualBuyerId,
          sellerId,
          currency: ad.currency,
          fiatCurrency: ad.fiatCurrency,
          cryptoAmount,
          fiatAmount,
          price:         ad.price,
          paymentMethod,
          paymentDeadline,
          status: 'pending',
        },
      });
    });

    // Auto-reply message from seller
    if (ad.autoReply) {
      await prisma.p2pMessage.create({
        data: { orderId: order.id, senderId: sellerId, message: ad.autoReply, msgType: 'system' },
      });
    }

    // System message
    await prisma.p2pMessage.create({
      data: {
        orderId: order.id, senderId: sellerId,
        message: `Order created. ${ad.type === 'SELL' ? `Please transfer ${fiatAmount} ${ad.fiatCurrency} via ${paymentMethod}. You have ${ad.paymentWindow} minutes.` : `Waiting for buyer to confirm payment.`}`,
        msgType: 'system',
      },
    });

    // Notify both parties
    io.to(`user:${actualBuyerId}`).emit('p2p:order_created', { orderId: order.id, role: 'buyer' });
    io.to(`user:${sellerId}`).emit('p2p:order_created', { orderId: order.id, role: 'seller' });

    const escrow = await maybeInitializeEscrow(order.id).catch(() => null);

    res.status(201).json({ success: true, data: { ...order, paymentDeadline, escrow } });
  } catch (err) { next(err); }
}

// ─── GET /p2p/orders — my orders ─────────────────────────────────────────────

export async function getMyOrders(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const status = req.query.status as string;
    const page   = parseInt(req.query.page as string) || 1;
    const limit  = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const where: any = {
      OR: [{ buyerId: userId }, { sellerId: userId }],
    };
    if (status) where.status = status;

    const [items, total] = await Promise.all([
      prisma.p2pOrder.findMany({
        where,
        include: {
          ad: { select: { type: true, paymentMethods: true } },
          escrow: true,
          buyer:  { select: { id: true, kycLevel: true } },
          seller: { select: { id: true, kycLevel: true } },
          _count: { select: { messages: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.p2pOrder.count({ where }),
    ]);

    const enriched = items.map((o) => ({
      ...o,
      myRole: o.buyerId === userId ? 'buyer' : 'seller',
    }));

    res.json({ success: true, items: enriched, total, page, pages: Math.ceil(total / limit) });
  } catch (err) { next(err); }
}

// ─── GET /p2p/orders/:id — order detail ──────────────────────────────────────

export async function getOrderDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const userId  = uid(req);
    const orderId = req.params.id;

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, OR: [{ buyerId: userId }, { sellerId: userId }] },
      include: {
        ad:       { select: { type: true, paymentMethods: true, terms: true, userId: true } },
        buyer:    { select: { id: true, kycLevel: true, createdAt: true } },
        seller:   { select: { id: true, kycLevel: true, createdAt: true } },
        escrow:   true,
        messages: { orderBy: { createdAt: 'asc' } },
        dispute:  true,
      },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    res.json({ success: true, data: { ...order, myRole: order.buyerId === userId ? 'buyer' : 'seller' } });
  } catch (err) { next(err); }
}

// ─── POST /p2p/orders/:id/paid — buyer marks payment sent ────────────────────

export async function markPaid(req: Request, res: Response, next: NextFunction) {
  try {
    const userId      = uid(req);
    const orderId     = req.params.id;
    const paymentRef  = req.body.paymentRef as string; // UTR / transaction ref

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, buyerId: userId, status: 'pending' },
      include: { escrow: true },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found or not in pending state' });
      return;
    }

    if (new Date() > order.paymentDeadline) {
      res.status(400).json({ success: false, code: 'PAYMENT_TIMEOUT', message: 'Payment window expired' });
      return;
    }

    if (order.escrow && order.escrow.status !== 'funded') {
      res.status(409).json({
        success: false,
        code: 'ESCROW_NOT_FUNDED',
        message: 'Wait until the on-chain escrow wallet is fully funded before marking payment as sent.',
      });
      return;
    }

    await prisma.p2pOrder.update({
      where: { id: orderId },
      data:  { status: 'paid', paidAt: new Date(), paymentRef: paymentRef || null },
    });

    await prisma.p2pMessage.create({
      data: { orderId, senderId: userId, message: `Payment sent${paymentRef ? ` (Ref: ${paymentRef})` : ''}. Please release crypto.`, msgType: 'system' },
    });

    // Notify seller
    io.to(`user:${order.sellerId}`).emit('p2p:payment_marked', { orderId, paymentRef });

    res.json({ success: true, message: 'Payment marked. Waiting for seller to release crypto.' });
  } catch (err) { next(err); }
}

// ─── POST /p2p/orders/:id/release — seller releases crypto ───────────────────

export async function releaseCrypto(req: Request, res: Response, next: NextFunction) {
  try {
    const userId  = uid(req);
    const orderId = req.params.id;

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, sellerId: userId, status: 'paid' },
      include: { escrow: true },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found or not in paid state' });
      return;
    }

    if (order.escrow) {
      const releasedEscrow = await releaseEscrow(orderId);

      await prisma.$transaction(async (tx) => {
        const sellerWallet = await tx.walletAccount.findFirst({
          where: { userId: order.sellerId, currency: order.currency },
        });

        if (sellerWallet) {
          await tx.walletAccount.update({
            where: { id: sellerWallet.id },
            data: {
              frozen: { decrement: Number(order.cryptoAmount) },
              balance: { decrement: Number(order.cryptoAmount) },
            },
          });

          await tx.ledgerEntry.create({
            data: {
              userId: order.sellerId,
              currency: order.currency,
              type: 'transfer_out',
              amount: -Number(order.cryptoAmount),
              balanceBefore: Number(sellerWallet.balance),
              balanceAfter: Number(sellerWallet.balance) - Number(order.cryptoAmount),
              refType: 'p2p_order',
              refId: orderId,
              note: `P2P on-chain escrow release for order ${orderId}`,
            },
          });
        }

        await tx.p2pOrder.update({
          where: { id: orderId },
          data: { status: 'completed', releasedAt: new Date() },
        });

        await tx.p2pAd.update({
          where: { id: order.adId },
          data: { completedOrders: { increment: 1 } },
        });
      });

      await prisma.p2pMessage.create({
        data: {
          orderId,
          senderId: userId,
          message: `Crypto released on-chain to buyer deposit wallet. Tx: ${releasedEscrow?.releaseTxHash || 'pending'}. Buyer balance updates after network confirmation.`,
          msgType: 'system',
        },
      });

      io.to(`user:${order.buyerId}`).emit('p2p:crypto_released', {
        orderId,
        currency: order.currency,
        cryptoAmount: order.cryptoAmount,
        onChain: true,
      });

      res.json({ success: true, message: `${order.cryptoAmount} ${order.currency} released from on-chain escrow.` });
      return;
    }

    await prisma.$transaction(async (tx) => {
      const sellerWallet = await tx.walletAccount.findFirst({
        where: { userId: order.sellerId, currency: order.currency },
      });
      if (sellerWallet) {
        await tx.walletAccount.update({
          where: { id: sellerWallet.id },
          data:  {
            frozen:  { decrement: Number(order.cryptoAmount) },
            balance: { decrement: Number(order.cryptoAmount) },
          },
        });
      }

      const buyerWallet = await tx.walletAccount.findFirst({
        where: { userId: order.buyerId, currency: order.currency },
      });

      if (buyerWallet) {
        await tx.walletAccount.update({
          where: { id: buyerWallet.id },
          data:  { balance: { increment: Number(order.cryptoAmount) } },
        });
      } else {
        await tx.walletAccount.create({
          data: {
            userId:   order.buyerId,
            currency: order.currency,
            network:  'P2P',
            address:  `p2p_${order.buyerId}_${order.currency}`,
            hdIndex:  0,
            balance:  order.cryptoAmount,
          },
        });
      }

      const now = new Date();
      await tx.ledgerEntry.createMany({
        data: [
          {
            userId:       order.sellerId,
            currency:     order.currency,
            type:         'transfer_out',
            amount:       -Number(order.cryptoAmount),
            balanceBefore: Number(sellerWallet?.balance ?? 0),
            balanceAfter:  Number(sellerWallet?.balance ?? 0) - Number(order.cryptoAmount),
            refType: 'p2p_order',
            refId:   orderId,
            note:    `P2P sale: ${order.cryptoAmount} ${order.currency}`,
          },
          {
            userId:       order.buyerId,
            currency:     order.currency,
            type:         'transfer_in',
            amount:       Number(order.cryptoAmount),
            balanceBefore: Number(buyerWallet?.balance ?? 0),
            balanceAfter:  Number(buyerWallet?.balance ?? 0) + Number(order.cryptoAmount),
            refType: 'p2p_order',
            refId:   orderId,
            note:    `P2P purchase: ${order.cryptoAmount} ${order.currency}`,
          },
        ],
      });

      await tx.p2pOrder.update({
        where: { id: orderId },
        data:  { status: 'completed', releasedAt: now },
      });

      await tx.p2pAd.update({
        where: { id: order.adId },
        data:  { completedOrders: { increment: 1 } },
      });
    });

    await prisma.p2pMessage.create({
      data: { orderId, senderId: userId, message: `Crypto released! ${order.cryptoAmount} ${order.currency} sent to buyer.`, msgType: 'system' },
    });

    io.to(`user:${order.buyerId}`).emit('p2p:crypto_released', {
      orderId,
      currency: order.currency,
      cryptoAmount: order.cryptoAmount,
    });

    res.json({ success: true, message: `${order.cryptoAmount} ${order.currency} released to buyer.` });
  } catch (err) { next(err); }
}

// ─── POST /p2p/orders/:id/cancel — cancel order ──────────────────────────────

export async function cancelOrder(req: Request, res: Response, next: NextFunction) {
  try {
    const userId  = uid(req);
    const orderId = req.params.id;
    const { reason } = req.body;

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, OR: [{ buyerId: userId }, { sellerId: userId }], status: 'pending' },
      include: { escrow: true },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found or cannot be cancelled' });
      return;
    }

    await prisma.$transaction(async (tx) => {
      // Unfreeze crypto (return to ad's available amount)
      await tx.p2pAd.update({
        where: { id: order.adId },
        data:  { availableAmount: { increment: Number(order.cryptoAmount) }, status: 'active' },
      });

      // If it was a BUY ad and initiator was selling, unfreeze their crypto
      const ad = await tx.p2pAd.findUnique({ where: { id: order.adId } });
      if (ad?.type === 'BUY' && order.sellerId === userId) {
        const wallet = await tx.walletAccount.findFirst({ where: { userId, currency: order.currency } });
        if (wallet) {
          await tx.walletAccount.update({
            where: { id: wallet.id },
            data:  { frozen: { decrement: Number(order.cryptoAmount) } },
          });
        }
      }

      await tx.p2pOrder.update({
        where: { id: orderId },
        data:  { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason || null },
      });
    });

    if (order.escrow) {
      await prisma.p2pEscrow.update({
        where: { id: order.escrow.id },
        data: {
          status: order.escrow.status === 'funded' ? 'refund_pending' : order.escrow.status,
        },
      });
      await refundEscrow(orderId).catch(() => {});
    }

    await prisma.p2pMessage.create({
      data: { orderId, senderId: userId, message: `Order cancelled${reason ? `: ${reason}` : ''}.`, msgType: 'system' },
    });

    const otherId = order.buyerId === userId ? order.sellerId : order.buyerId;
    io.to(`user:${otherId}`).emit('p2p:order_cancelled', { orderId, reason });

    res.json({ success: true, message: 'Order cancelled' });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CHAT
// ═══════════════════════════════════════════════════════════════════════════════

// ─── POST /p2p/orders/:id/messages — send message ────────────────────────────

export const sendMessageValidation = [
  body('message').optional().isString().trim().isLength({ min: 1, max: 1000 }),
  body('content').optional().isString().trim().isLength({ min: 1, max: 1000 }),
  body('msgType').optional().isIn(['text', 'image']),
];

export async function sendMessage(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId  = uid(req);
    const orderId = req.params.id;
    const message = String(req.body.message ?? req.body.content ?? '').trim();
    const { msgType = 'text', imageUrl } = req.body;

    if (!message) {
      res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: [{ msg: 'message is required', path: 'message' }] });
      return;
    }

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, OR: [{ buyerId: userId }, { sellerId: userId }] },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    if (order.status === 'completed' || order.status === 'cancelled') {
      res.status(400).json({ success: false, message: 'Cannot message on a closed order' });
      return;
    }

    const msg = await prisma.p2pMessage.create({
      data: { orderId, senderId: userId, message, msgType, imageUrl: imageUrl || null },
    });

    // Push to other party
    const otherId = order.buyerId === userId ? order.sellerId : order.buyerId;
    io.to(`user:${otherId}`).emit('p2p:message', { orderId, msg });

    res.status(201).json({ success: true, data: msg });
  } catch (err) { next(err); }
}

// ─── GET /p2p/orders/:id/messages — get chat ─────────────────────────────────

export async function getMessages(req: Request, res: Response, next: NextFunction) {
  try {
    const userId  = uid(req);
    const orderId = req.params.id;

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, OR: [{ buyerId: userId }, { sellerId: userId }] },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    const messages = await prisma.p2pMessage.findMany({
      where: { orderId },
      include: { sender: { select: { id: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const enriched = messages.map((m) => ({
      ...m,
      isMe: m.senderId === userId,
    }));

    res.json({ success: true, data: enriched });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISPUTES
// ═══════════════════════════════════════════════════════════════════════════════

// ─── POST /p2p/orders/:id/dispute — raise dispute ────────────────────────────

export const raiseDisputeValidation = [
  body('reason').isString().trim().isLength({ min: 10, max: 500 }),
  body('evidence').optional().isString().trim().isLength({ max: 2000 }),
];

export async function raiseDispute(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId  = uid(req);
    const orderId = req.params.id;
    const { reason, evidence } = req.body;

    const order = await prisma.p2pOrder.findFirst({
      where: { id: orderId, OR: [{ buyerId: userId }, { sellerId: userId }], status: 'paid' },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found or not in paid state' });
      return;
    }

    const existing = await prisma.p2pDispute.findUnique({ where: { orderId } });
    if (existing) {
      res.status(409).json({ success: false, code: 'DISPUTE_EXISTS', message: 'Dispute already raised for this order' });
      return;
    }

    const dispute = await prisma.$transaction(async (tx) => {
      // Change order status to disputed
      await tx.p2pOrder.update({ where: { id: orderId }, data: { status: 'disputed' } });

      return tx.p2pDispute.create({
        data: { orderId, raisedBy: userId, reason, evidence: evidence || null },
      });
    });

    await prisma.p2pMessage.create({
      data: { orderId, senderId: userId, message: `Dispute raised: ${reason}`, msgType: 'system' },
    });

    // Notify other party + admin channel
    const otherId = order.buyerId === userId ? order.sellerId : order.buyerId;
    io.to(`user:${otherId}`).emit('p2p:dispute_raised', { orderId, reason });
    io.to('admin').emit('p2p:new_dispute', { orderId, disputeId: dispute.id, reason });

    res.status(201).json({ success: true, data: dispute, message: 'Dispute raised. Admin will review within 24 hours.' });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PAYMENT METHODS
// ═══════════════════════════════════════════════════════════════════════════════

export const addPaymentMethodValidation = [
  body('type').isIn(['UPI', 'IMPS', 'Bank Transfer', 'Paytm', 'PhonePe', 'GPay', 'NEFT', 'RTGS']),
  body('name').isString().trim().isLength({ min: 2, max: 60 }),
  body('details').isObject(),
];

export async function addPaymentMethod(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId = uid(req);
    const { type, name, details, isDefault = false } = req.body;

    if (isDefault) {
      await prisma.p2pPaymentMethod.updateMany({
        where: { userId }, data: { isDefault: false },
      });
    }

    const pm = await prisma.p2pPaymentMethod.create({
      data: { userId, type, name, details, isDefault },
    });
    res.status(201).json({ success: true, data: pm });
  } catch (err) { next(err); }
}

export async function getPaymentMethods(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const pms = await prisma.p2pPaymentMethod.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    res.json({ success: true, data: pms });
  } catch (err) { next(err); }
}

export async function deletePaymentMethod(req: Request, res: Response, next: NextFunction) {
  try {
    const userId = uid(req);
    const { id } = req.params;

    const pm = await prisma.p2pPaymentMethod.findFirst({ where: { id, userId } });
    if (!pm) {
      res.status(404).json({ success: false, message: 'Payment method not found' });
      return;
    }

    await prisma.p2pPaymentMethod.delete({ where: { id } });
    res.json({ success: true });
  } catch (err) { next(err); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN — Dispute resolution
// ═══════════════════════════════════════════════════════════════════════════════

export async function listDisputes(req: Request, res: Response, next: NextFunction) {
  try {
    const status = req.query.status as string || 'open';
    const disputes = await prisma.p2pDispute.findMany({
      where: { status },
      include: {
        order: {
          include: {
            buyer:  { select: { id: true, email: true } },
            seller: { select: { id: true, email: true } },
            escrow: true,
          },
        },
        raiser: { select: { id: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ success: true, data: disputes });
  } catch (err) { next(err); }
}

export async function resolveDispute(req: Request, res: Response, next: NextFunction) {
  try {
    const adminId     = uid(req);
    const { id }      = req.params;
    const { winner, resolution } = req.body; // winner: "buyer" | "seller"

    const dispute = await prisma.p2pDispute.findUnique({
      where: { id },
      include: { order: { include: { escrow: true } } },
    });

    if (!dispute) {
      res.status(404).json({ success: false, message: 'Dispute not found' });
      return;
    }

    const order = dispute.order;

    await prisma.$transaction(async (tx) => {
      if (winner === 'buyer') {
        if (order.escrow) {
          await releaseEscrow(order.id);
          const sellerWallet = await tx.walletAccount.findFirst({ where: { userId: order.sellerId, currency: order.currency } });
          if (sellerWallet) {
            await tx.walletAccount.update({
              where: { id: sellerWallet.id },
              data:  { frozen: { decrement: Number(order.cryptoAmount) }, balance: { decrement: Number(order.cryptoAmount) } },
            });
          }
        } else {
          const sellerWallet = await tx.walletAccount.findFirst({ where: { userId: order.sellerId, currency: order.currency } });
          const buyerWallet  = await tx.walletAccount.findFirst({ where: { userId: order.buyerId,  currency: order.currency } });

          if (sellerWallet) {
            await tx.walletAccount.update({
              where: { id: sellerWallet.id },
              data:  { frozen: { decrement: Number(order.cryptoAmount) }, balance: { decrement: Number(order.cryptoAmount) } },
            });
          }
          if (buyerWallet) {
            await tx.walletAccount.update({
              where: { id: buyerWallet.id },
              data:  { balance: { increment: Number(order.cryptoAmount) } },
            });
          }
        }

        await tx.p2pOrder.update({ where: { id: order.id }, data: { status: 'completed', releasedAt: new Date() } });
      } else {
        if (order.escrow) {
          await refundEscrow(order.id);
        }
        const sellerWallet = await tx.walletAccount.findFirst({ where: { userId: order.sellerId, currency: order.currency } });
        if (sellerWallet) {
          await tx.walletAccount.update({
            where: { id: sellerWallet.id },
            data:  { frozen: { decrement: Number(order.cryptoAmount) } },
          });
        }
        // Return crypto back to ad's available
        await tx.p2pAd.update({ where: { id: order.adId }, data: { availableAmount: { increment: Number(order.cryptoAmount) }, status: 'active' } });
        await tx.p2pOrder.update({ where: { id: order.id }, data: { status: 'cancelled', cancelReason: `Admin resolved in seller's favor: ${resolution}` } });
      }

      await tx.p2pDispute.update({
        where: { id },
        data:  { status: 'resolved', resolution, resolvedBy: adminId, resolvedAt: new Date() },
      });
    });

    // Notify both parties
    io.to(`user:${order.buyerId}`).emit('p2p:dispute_resolved', { orderId: order.id, winner, resolution });
    io.to(`user:${order.sellerId}`).emit('p2p:dispute_resolved', { orderId: order.id, winner, resolution });

    res.json({ success: true, message: `Dispute resolved in ${winner}'s favor` });
  } catch (err) { next(err); }
}

// ─── GET /p2p/stats — platform P2P stats (public) ────────────────────────────

export async function getP2pStats(req: Request, res: Response, next: NextFunction) {
  try {
    const [totalOrders, completedOrders, totalAds, activeAds] = await Promise.all([
      prisma.p2pOrder.count(),
      prisma.p2pOrder.count({ where: { status: 'completed' } }),
      prisma.p2pAd.count(),
      prisma.p2pAd.count({ where: { status: 'active' } }),
    ]);

    res.json({
      success: true,
      data: { totalOrders, completedOrders, successRate: totalOrders > 0 ? ((completedOrders / totalOrders) * 100).toFixed(1) + '%' : '0%', totalAds, activeAds },
    });
  } catch (err) { next(err); }
}
