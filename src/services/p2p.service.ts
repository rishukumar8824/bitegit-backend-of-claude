/**
 * P2P Background Services
 * ────────────────────────
 * - Auto-cancel expired pending orders (payment window timeout)
 */

import prisma from '../config/database';
import { io } from '../server';
import { refundEscrow } from './p2p-escrow.service';

let p2pSweeperRunning = false;

export async function startP2pSweeper() {
  if (p2pSweeperRunning) return;
  p2pSweeperRunning = true;
  console.log('🤝 P2P order sweeper started');
  setInterval(cancelExpiredOrders, 60_000); // check every minute
}

async function cancelExpiredOrders() {
  const expired = await prisma.p2pOrder.findMany({
    where: {
      status: 'pending',
      paymentDeadline: { lt: new Date() },
    },
    select: { id: true, adId: true, buyerId: true, sellerId: true, cryptoAmount: true, currency: true, escrow: true },
  });

  for (const order of expired) {
    try {
      await prisma.$transaction(async (tx) => {
        // Return crypto to ad's available amount
        await tx.p2pAd.update({
          where: { id: order.adId },
          data: {
            availableAmount: { increment: Number(order.cryptoAmount) },
            status: 'active',
          },
        });

        await tx.p2pOrder.update({
          where: { id: order.id },
          data: {
            status:       'cancelled',
            cancelledAt:  new Date(),
            cancelReason: 'Payment window expired',
          },
        });
      });

      if (order.escrow) {
        await refundEscrow(order.id).catch(() => {});
      }

      await prisma.p2pMessage.create({
        data: {
          orderId:  order.id,
          senderId: order.sellerId,
          message:  'Order automatically cancelled: payment window expired.',
          msgType:  'system',
        },
      });

      // Notify both parties
      io.to(`user:${order.buyerId}`).emit('p2p:order_expired', { orderId: order.id });
      io.to(`user:${order.sellerId}`).emit('p2p:order_expired', { orderId: order.id });

      console.log(`⏰ P2P order ${order.id} auto-cancelled (payment timeout)`);
    } catch (err) {
      console.error(`P2P sweeper error for order ${order.id}:`, err);
    }
  }
}
