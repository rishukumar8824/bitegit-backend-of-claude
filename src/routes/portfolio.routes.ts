import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { getPortfolioSummary, getPnlHistory, getTradingStats } from '../controllers/portfolio.controller';

const router = Router();
router.use(authenticate);

router.get('/summary', getPortfolioSummary);  // full equity + positions snapshot
router.get('/pnl',     getPnlHistory);         // daily PnL chart (up to 90d)
router.get('/stats',   getTradingStats);        // trading statistics

export default router;
