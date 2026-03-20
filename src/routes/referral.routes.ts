import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getMyReferrals,
  getReferralStats,
  getReferralCommissionHistory,
} from '../controllers/referral.controller';

const router = Router();
router.use(authenticate);

router.get('/',       getMyReferrals);   // GET /api/v1/referral — list my referrals
router.get('/stats',  getReferralStats); // GET /api/v1/referral/stats — earnings summary
router.get('/history', getReferralCommissionHistory);

export default router;
