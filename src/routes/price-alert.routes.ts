import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createMyPriceAlert,
  createPriceAlertValidation,
  deleteMyPriceAlert,
  getMyPriceAlerts,
  updateMyPriceAlert,
  updatePriceAlertValidation,
} from '../controllers/price-alert.controller';

const router = Router();

router.use(authenticate);

router.get('/', getMyPriceAlerts);
router.post('/', createPriceAlertValidation, createMyPriceAlert);
router.patch('/:id', updatePriceAlertValidation, updateMyPriceAlert);
router.delete('/:id', deleteMyPriceAlert);

export default router;
