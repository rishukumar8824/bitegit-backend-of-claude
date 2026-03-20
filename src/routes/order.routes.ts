import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  placeOrder, placeOrderValidation,
  cancelOrder,
  getOpenOrders,
  getOrderHistory,
  getMyTrades,
} from '../controllers/order.controller';

const router = Router();
router.use(authenticate);

router.post('/',           placeOrderValidation, placeOrder);
router.delete('/:id',      cancelOrder);
router.get('/open',        getOpenOrders);
router.get('/history',     getOrderHistory);
router.get('/trades',      getMyTrades);

export default router;
