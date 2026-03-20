import prisma from '../config/database';
import { io } from '../server';
import {
  broadcastTRXTransfer,
  broadcastTRXWithdrawal,
  broadcastUSDTTransfer,
  broadcastUSDTWithdrawal,
  deriveAddress,
  getHotWallet,
  getOnChainTRXBalance,
  getOnChainUSDTBalance,
  getOrCreateWallet,
} from './tron.service';

const ESCROW_NETWORK = 'TRC20';
const ESCROW_CURRENCY = 'USDT';
const ESCROW_GAS_TRX = parseFloat(process.env.P2P_ESCROW_GAS_TRX || '12');
const ESCROW_INTERVAL_MS = 20_000;
const ESCROW_TOLERANCE = 0.01;

let escrowMonitorStarted = false;

function supportsOnChainEscrow(currency: string) {
  return currency.toUpperCase() === ESCROW_CURRENCY;
}

async function nextEscrowHdIndex() {
  const [wallets, escrows] = await Promise.all([
    prisma.walletAccount.aggregate({
      where: { network: ESCROW_NETWORK },
      _max: { hdIndex: true },
    }),
    prisma.p2pEscrow.aggregate({
      where: { network: ESCROW_NETWORK },
      _max: { hdIndex: true },
    }),
  ]);

  const maxWalletIndex = wallets._max.hdIndex ?? 0;
  const maxEscrowIndex = escrows._max.hdIndex ?? 0;
  return Math.max(maxWalletIndex, maxEscrowIndex) + 1;
}

async function ensureEscrowGas(address: string) {
  const trxBalance = await getOnChainTRXBalance(address);
  if (trxBalance >= 3) {
    return null;
  }
  return broadcastTRXWithdrawal(address, ESCROW_GAS_TRX.toString());
}

async function ensureEscrowMessage(orderId: string, senderId: string, message: string) {
  await prisma.p2pMessage.create({
    data: {
      orderId,
      senderId,
      message,
      msgType: 'system',
    },
  });
}

export async function maybeInitializeEscrow(orderId: string) {
  const order = await prisma.p2pOrder.findUnique({
    where: { id: orderId },
    include: {
      ad: true,
      escrow: true,
    },
  });

  if (!order || order.escrow || !supportsOnChainEscrow(order.currency)) {
    return order?.escrow ?? null;
  }

  const hdIndex = await nextEscrowHdIndex();
  const { address } = await deriveAddress(hdIndex);
  const buyerWallet = await getOrCreateWallet(order.buyerId, ESCROW_CURRENCY, ESCROW_NETWORK);

  const escrow = await prisma.p2pEscrow.create({
    data: {
      orderId: order.id,
      network: ESCROW_NETWORK,
      currency: ESCROW_CURRENCY,
      address,
      hdIndex,
      expectedAmount: order.cryptoAmount,
      buyerReleaseAddress: buyerWallet.address,
      status: 'funding',
      expiresAt: order.paymentDeadline,
    },
  });

  try {
    const [gasFundingTxHash, fundingTxHash] = await Promise.all([
      broadcastTRXWithdrawal(address, ESCROW_GAS_TRX.toString()),
      broadcastUSDTWithdrawal(address, order.cryptoAmount.toString()),
    ]);

    const updated = await prisma.p2pEscrow.update({
      where: { id: escrow.id },
      data: {
        gasFundingTxHash,
        fundingTxHash,
        status: 'funding',
      },
    });

    await ensureEscrowMessage(
      order.id,
      order.sellerId,
      `On-chain escrow funding started on TRC20. Escrow wallet ${address} is being funded with ${order.cryptoAmount} ${order.currency}.`
    );

    return updated;
  } catch (error: any) {
    const failed = await prisma.p2pEscrow.update({
      where: { id: escrow.id },
      data: { status: 'funding_failed' },
    });

    await ensureEscrowMessage(
      order.id,
      order.sellerId,
      `On-chain escrow funding could not be completed automatically: ${error?.message || 'unknown error'}. You can cancel and retry this order.`
    );

    return failed;
  }
}

export async function refundEscrow(orderId: string) {
  const order = await prisma.p2pOrder.findUnique({
    where: { id: orderId },
    include: { escrow: true },
  });

  if (!order?.escrow) {
    return null;
  }

  const escrow = order.escrow;
  if (escrow.status === 'released' || escrow.status === 'refunded') {
    return escrow;
  }

  const { address: hotWalletAddress } = await getHotWallet();
  const balance = parseFloat(await getOnChainUSDTBalance(escrow.address));

  if (balance <= ESCROW_TOLERANCE) {
    return prisma.p2pEscrow.update({
      where: { id: escrow.id },
      data: {
        fundedAmount: balance,
        status: 'refunded',
        refundedAt: new Date(),
      },
    });
  }

  const { privateKey } = await deriveAddress(escrow.hdIndex);
  await ensureEscrowGas(escrow.address);
  const refundTxHash = await broadcastUSDTTransfer(privateKey, hotWalletAddress, balance.toFixed(6));

  const updated = await prisma.p2pEscrow.update({
    where: { id: escrow.id },
    data: {
      fundedAmount: balance,
      refundTxHash,
      status: 'refunded',
      refundedAt: new Date(),
    },
  });

  await ensureEscrowMessage(
    order.id,
    order.sellerId,
    `On-chain escrow refund sent back to the exchange hot wallet. Refund tx: ${refundTxHash}.`
  );

  return updated;
}

export async function releaseEscrow(orderId: string) {
  const order = await prisma.p2pOrder.findUnique({
    where: { id: orderId },
    include: { escrow: true },
  });

  if (!order?.escrow) {
    return null;
  }

  const escrow = order.escrow;
  if (escrow.status !== 'funded') {
    throw new Error('ESCROW_NOT_READY');
  }

  const { privateKey } = await deriveAddress(escrow.hdIndex);
  await ensureEscrowGas(escrow.address);

  const releaseTxHash = await broadcastUSDTTransfer(
    privateKey,
    escrow.buyerReleaseAddress,
    Number(order.cryptoAmount).toFixed(6)
  );

  const updated = await prisma.p2pEscrow.update({
    where: { id: escrow.id },
    data: {
      releaseTxHash,
      status: 'released',
      releasedAt: new Date(),
    },
  });

  await ensureEscrowMessage(
    order.id,
    order.sellerId,
    `On-chain escrow released to buyer deposit address ${escrow.buyerReleaseAddress}. Release tx: ${releaseTxHash}.`
  );

  return updated;
}

async function syncEscrowFunding() {
  const escrows = await prisma.p2pEscrow.findMany({
    where: { status: { in: ['funding', 'refund_pending'] } },
    include: {
      order: true,
    },
  });

  for (const escrow of escrows) {
    try {
      const balance = parseFloat(await getOnChainUSDTBalance(escrow.address));

      if (escrow.status === 'refund_pending') {
        if (balance > ESCROW_TOLERANCE) {
          await refundEscrow(escrow.orderId);
        } else {
          await prisma.p2pEscrow.update({
            where: { id: escrow.id },
            data: {
              fundedAmount: balance,
              status: 'refunded',
              refundedAt: new Date(),
            },
          });
        }
        continue;
      }

      const isFunded = balance + ESCROW_TOLERANCE >= Number(escrow.expectedAmount);
      const nextData: Record<string, any> = {
        fundedAmount: balance,
      };

      if (isFunded && escrow.status !== 'funded') {
        nextData.status = 'funded';
        nextData.fundedAt = new Date();
      }

      if (Object.keys(nextData).length > 0) {
        const updated = await prisma.p2pEscrow.update({
          where: { id: escrow.id },
          data: nextData,
        });

        if (isFunded) {
          await ensureEscrowMessage(
            escrow.orderId,
            escrow.order.sellerId,
            `On-chain escrow is now funded with ${balance.toFixed(6)} ${escrow.currency}. Buyer can safely proceed with fiat payment.`
          );

          io.to(`user:${escrow.order.buyerId}`).emit('p2p:escrow_funded', {
            orderId: escrow.orderId,
            escrow: updated,
          });
          io.to(`user:${escrow.order.sellerId}`).emit('p2p:escrow_funded', {
            orderId: escrow.orderId,
            escrow: updated,
          });
        }
      }
    } catch (error) {
      console.error(`P2P escrow sync failed for ${escrow.id}:`, error);
    }
  }
}

export function startP2pEscrowMonitor() {
  if (escrowMonitorStarted) return;
  escrowMonitorStarted = true;
  console.log('🔐 P2P escrow monitor started');
  syncEscrowFunding().catch((err) => console.error('P2P escrow bootstrap error:', err));
  setInterval(() => {
    syncEscrowFunding().catch((err) => console.error('P2P escrow monitor error:', err));
  }, ESCROW_INTERVAL_MS);
}
