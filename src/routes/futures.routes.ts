import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  openPositionHandler,  openPositionValidation,
  closePositionHandler, closePositionValidation,
  getPositions,
  adjustLeverage,       adjustLeverageValidation,
  setTpSl,              tpslValidation,
  getPositionHistory,
  getFuturesInfo,
} from '../controllers/futures.controller';

const router = Router();

// Public
router.get('/info', getFuturesInfo);

// Auth required
router.use(authenticate);

router.get('/positions',         getPositions);
router.get('/positions/history', getPositionHistory);
router.post('/positions',        sensitiveLimiter, openPositionValidation,  openPositionHandler);
router.post('/positions/:symbol/close', sensitiveLimiter, closePositionValidation, closePositionHandler);
router.patch('/positions/:symbol/leverage', adjustLeverageValidation, adjustLeverage);
router.patch('/positions/:symbol/tpsl',     tpslValidation, setTpSl);

export default router;
