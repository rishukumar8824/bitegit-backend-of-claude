import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  followTrader,
  followTraderValidation,
  listTraders,
  listTradersValidation,
  myFollows,
  myTraderProfile,
  myTrades,
  unfollowTrader,
  unfollowTraderValidation,
  upsertTraderProfile,
  upsertTraderProfileValidation,
} from '../controllers/copy.controller';

const router = Router();

router.use(authenticate);

router.get('/traders', listTradersValidation, listTraders);
router.get('/follows', myFollows);
router.get('/trades', myTrades);
router.get('/profile/me', myTraderProfile);
router.put('/profile/me', sensitiveLimiter, upsertTraderProfileValidation, upsertTraderProfile);
router.post('/follow', sensitiveLimiter, followTraderValidation, followTrader);
router.post('/unfollow', sensitiveLimiter, unfollowTraderValidation, unfollowTrader);

export default router;
