import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  listProducts,
  summary,
  positions,
  stake,
  stakeValidation,
  unstake,
  unstakeValidation,
} from '../controllers/earn.controller';

const router = Router();

router.use(authenticate);

router.get('/products', listProducts);
router.get('/summary', summary);
router.get('/positions', positions);
router.post('/stake', sensitiveLimiter, stakeValidation, stake);
router.post('/unstake', sensitiveLimiter, unstakeValidation, unstake);

export default router;
