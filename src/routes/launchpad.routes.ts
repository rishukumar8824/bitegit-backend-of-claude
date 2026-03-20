import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  listProjects,
  subscribe,
  subscribeValidation,
} from '../controllers/launchpad.controller';

const router = Router();

router.use(authenticate);
router.get('/projects', listProjects);
router.post('/projects/:projectId/subscribe', sensitiveLimiter, subscribeValidation, subscribe);

export default router;
