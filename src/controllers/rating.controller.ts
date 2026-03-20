/**
 * P2P Rating Controller
 * ─────────────────────
 * Buyers and sellers rate each other after a completed P2P order.
 * One rating per person per order. 1–5 stars + optional comment.
 */

import { Request, Response, NextFunction } from 'express';
import { body, param, query, validationResult } from 'express-validator';
import prisma from '../config/database';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

// ─── POST /p2p/orders/:id/rate ────────────────────────────────────────────────
// Submit rating for a completed order

export const submitRatingValidation = [
  param('id').isUUID().withMessage('Invalid order ID'),
  body('rating').isInt({ min: 1, max: 5 }).withMessage('Rating must be 1–5'),
  body('comment').optional().isString().trim().isLength({ max: 500 }),
];

export async function submitRating(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const userId  = uid(req);
    const orderId = req.params.id;
    const { rating, comment } = req.body;

    const order = await prisma.p2pOrder.findUnique({
      where: { id: orderId },
    });
    if (!order) {
      res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    if (order.status !== 'completed') {
      res.status(400).json({
        success: false,
        code:    'ORDER_NOT_COMPLETED',
        message: 'Can only rate after order is completed',
      });
      return;
    }
    if (order.buyerId !== userId && order.sellerId !== userId) {
      res.status(403).json({ success: false, code: 'FORBIDDEN', message: 'Not a participant in this order' });
      return;
    }

    // Determine ratee and role
    const isBuyer  = order.buyerId  === userId;
    const rateeId  = isBuyer ? order.sellerId : order.buyerId;
    const role     = isBuyer ? 'buyer' : 'seller';

    // Check already rated
    const existing = await prisma.p2pRating.findUnique({
      where: { orderId_raterId: { orderId, raterId: userId } },
    });
    if (existing) {
      res.status(409).json({ success: false, code: 'ALREADY_RATED', message: 'You have already rated this order' });
      return;
    }

    const newRating = await prisma.p2pRating.create({
      data: { orderId, raterId: userId, rateeId, rating, comment, role },
    });

    res.status(201).json({ success: true, data: newRating });
  } catch (err) { next(err); }
}

// ─── GET /p2p/users/:userId/ratings ──────────────────────────────────────────
// Get all ratings received by a user (their public reputation)

export async function getUserRatings(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = req.params;
    const page  = parseInt(req.query.page  as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const skip  = (page - 1) * limit;

    const [ratings, total] = await Promise.all([
      prisma.p2pRating.findMany({
        where:   { rateeId: userId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          rater: { select: { id: true, email: true } },
          order: { select: { id: true, cryptoAmount: true, fiatAmount: true, currency: true } },
        },
      }),
      prisma.p2pRating.count({ where: { rateeId: userId } }),
    ]);

    // Compute aggregate stats
    const stats = await prisma.p2pRating.aggregate({
      where:  { rateeId: userId },
      _avg:   { rating: true },
      _count: { rating: true },
    });

    // Star distribution
    const distribution = await prisma.p2pRating.groupBy({
      by:     ['rating'],
      where:  { rateeId: userId },
      _count: { rating: true },
      orderBy: { rating: 'asc' },
    });

    const dist: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    for (const d of distribution) dist[d.rating] = d._count.rating;

    res.json({
      success: true,
      data:    ratings,
      total,
      page,
      pages:   Math.ceil(total / limit),
      summary: {
        averageRating: stats._avg.rating ? parseFloat(stats._avg.rating.toFixed(2)) : 0,
        totalRatings:  stats._count.rating,
        distribution:  dist,
      },
    });
  } catch (err) { next(err); }
}

// ─── GET /p2p/orders/:id/ratings ─────────────────────────────────────────────
// Get ratings for a specific order

export async function getOrderRatings(req: Request, res: Response, next: NextFunction) {
  try {
    const ratings = await prisma.p2pRating.findMany({
      where:   { orderId: req.params.id },
      include: {
        rater: { select: { id: true, email: true } },
      },
    });
    res.json({ success: true, data: ratings });
  } catch (err) { next(err); }
}
