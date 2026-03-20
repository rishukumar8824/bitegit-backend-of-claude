/**
 * BITEGIT Notification Service
 * ─────────────────────────────
 * In-app notifications stored in DB + real-time WebSocket push
 */

import prisma from '../config/database';
import { io } from '../server';
import { sendPushToUser } from './push.service';

export type NotifType =
  | 'deposit_detected'
  | 'deposit_credited'
  | 'withdrawal_requested'
  | 'withdrawal_approved'
  | 'withdrawal_rejected'
  | 'kyc_approved'
  | 'kyc_rejected'
  | 'order_filled'
  | 'order_cancelled'
  | 'position_liquidated'
  | 'security_login'
  | 'price_alert'
  | 'support_message'
  | 'system';

export interface CreateNotifParams {
  userId:  string;
  type:    NotifType;
  title:   string;
  message: string;
  data?:   Record<string, any>;
  push?:   boolean;
}

// ─── Create and push notification ────────────────────────────────────────────

export async function createNotification(params: CreateNotifParams) {
  const { userId, type, title, message, data, push = true } = params;

  const notif = await (prisma as any).notification.create({
    data: { userId, type, title, message, data: data ?? {}, read: false },
  });

  // Real-time push via WebSocket
  io.to(`user:${userId}`).emit('notification', {
    id:      notif.id,
    type,
    title,
    message,
    data:    data ?? {},
    read:    false,
    createdAt: notif.createdAt,
  });

  if (push) {
    try {
      await sendPushToUser(userId, {
        title,
        body: message,
        data: { type, ...(data ?? {}) },
      });
    } catch {
      // push failures should not block core flows
    }
  }

  return notif;
}

// ─── Convenience helpers ──────────────────────────────────────────────────────

export const notifyDepositDetected = (userId: string, amount: string, currency: string, txHash: string) =>
  createNotification({
    userId, type: 'deposit_detected',
    title:   `${currency} Deposit Detected`,
    message: `${amount} ${currency} deposit detected. Awaiting confirmation.`,
    data:    { amount, currency, txHash },
  });

export const notifyDepositCredited = (userId: string, amount: string, currency: string) =>
  createNotification({
    userId, type: 'deposit_credited',
    title:   `${currency} Deposit Credited`,
    message: `${amount} ${currency} has been credited to your account.`,
    data:    { amount, currency },
  });

export const notifyWithdrawalApproved = (userId: string, amount: string, currency: string, txHash: string) =>
  createNotification({
    userId, type: 'withdrawal_approved',
    title:   'Withdrawal Approved',
    message: `Your ${amount} ${currency} withdrawal has been processed.`,
    data:    { amount, currency, txHash },
  });

export const notifyWithdrawalRejected = (userId: string, amount: string, currency: string, reason?: string) =>
  createNotification({
    userId, type: 'withdrawal_rejected',
    title:   'Withdrawal Rejected',
    message: `Your ${amount} ${currency} withdrawal was rejected. ${reason ? `Reason: ${reason}` : 'Funds returned.'}`,
    data:    { amount, currency, reason },
  });

export const notifyKycApproved = (userId: string, level: number) =>
  createNotification({
    userId, type: 'kyc_approved',
    title:   `KYC Level ${level} Approved`,
    message: `Congratulations! Your identity verification (Level ${level}) has been approved.`,
    data:    { level },
  });

export const notifyKycRejected = (userId: string, level: number, reason?: string) =>
  createNotification({
    userId, type: 'kyc_rejected',
    title:   `KYC Level ${level} Rejected`,
    message: `Your KYC Level ${level} submission was rejected. ${reason || 'Please resubmit with correct documents.'}`,
    data:    { level, reason },
  });

export const notifyOrderFilled = (userId: string, symbol: string, side: string, qty: string, avgPrice: string) =>
  createNotification({
    userId, type: 'order_filled',
    title:   `Order Filled: ${symbol}`,
    message: `${side} ${qty} ${symbol} @ avg $${avgPrice} — order fully filled.`,
    data:    { symbol, side, qty, avgPrice },
  });

export const notifyLiquidation = (userId: string, symbol: string, markPrice: number) =>
  createNotification({
    userId, type: 'position_liquidated',
    title:   `Position Liquidated: ${symbol}`,
    message: `Your ${symbol} position was liquidated at mark price $${markPrice.toFixed(2)}.`,
    data:    { symbol, markPrice },
  });
