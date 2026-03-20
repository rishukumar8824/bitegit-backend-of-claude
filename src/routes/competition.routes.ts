import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  join,
  listCompetitions,
  listCompetitionsValidation,
} from '../controllers/competition.controller';

const router = Router();

router.use(authenticate);
router.get('/', listCompetitionsValidation, listCompetitions);
router.post('/:competitionId/join', sensitiveLimiter, join);

export default router;
