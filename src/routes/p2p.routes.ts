import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireAdmin }  from '../middleware/admin';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  // Ads
  listAds, createAd, createAdValidation, updateAd, getMyAds,
  // Orders
  createOrder, createOrderValidation,
  getMyOrders, getOrderDetail,
  markPaid, releaseCrypto, cancelOrder,
  // Chat
  sendMessage, sendMessageValidation, getMessages,
  // Disputes
  raiseDispute, raiseDisputeValidation,
  // Payment methods
  addPaymentMethod, addPaymentMethodValidation,
  getPaymentMethods, deletePaymentMethod,
  // Admin
  listDisputes, resolveDispute,
  // Stats
  getP2pStats,
} from '../controllers/p2p.controller';

const router = Router();

// ─── Public ───────────────────────────────────────────────────────────────────
router.get('/ads',   listAds);    // browse ads (no auth needed)
router.get('/stats', getP2pStats); // platform stats

// ─── Auth required ────────────────────────────────────────────────────────────
router.use(authenticate);

// Ads
router.get('/ads/my',    getMyAds);
router.post('/ads',      createAdValidation, createAd);
router.patch('/ads/:id', updateAd);

// Orders
router.get('/orders',         getMyOrders);
router.get('/orders/:id',     getOrderDetail);
router.post('/orders',        sensitiveLimiter, createOrderValidation, createOrder);
router.post('/orders/:id/paid',    markPaid);
router.post('/orders/:id/mark-paid', markPaid);
router.post('/orders/:id/release', releaseCrypto);
router.post('/orders/:id/cancel',  cancelOrder);

// Chat
router.get('/orders/:id/messages',  getMessages);
router.post('/orders/:id/messages', sendMessageValidation, sendMessage);

// Disputes
router.post('/orders/:id/dispute', raiseDisputeValidation, raiseDispute);

// Payment methods
router.get('/payment-methods',       getPaymentMethods);
router.post('/payment-methods',      addPaymentMethodValidation, addPaymentMethod);
router.delete('/payment-methods/:id', deletePaymentMethod);

// ─── Admin ────────────────────────────────────────────────────────────────────
router.get('/admin/disputes',            requireAdmin, listDisputes);
router.post('/admin/disputes/:id/resolve', requireAdmin, resolveDispute);

export default router;
