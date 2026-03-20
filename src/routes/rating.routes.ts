import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  submitRating, submitRatingValidation,
  getUserRatings,
  getOrderRatings,
} from '../controllers/rating.controller';

const router = Router();

// ─── Public ───────────────────────────────────────────────────────────────────
// Anyone can view a user's ratings / reputation
router.get('/users/:userId/ratings', getUserRatings);

// ─── Authenticated ────────────────────────────────────────────────────────────
router.use(authenticate);

// Submit rating for a completed P2P order
router.post('/orders/:id/rate', submitRatingValidation, submitRating);

// View ratings for a specific order
router.get('/orders/:id/ratings', getOrderRatings);

export default router;
