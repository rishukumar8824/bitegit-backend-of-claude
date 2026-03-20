import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  getNotifications,
  markRead,
  markAllRead,
  deleteNotification,
  savePushToken,
  registerPushTokenValidation,
} from '../controllers/notification.controller';

const router = Router();
router.use(authenticate);

router.get('/',                getNotifications); // GET  /api/v1/notifications?unread=true
router.patch('/:id/read',      markRead);          // PATCH /api/v1/notifications/:id/read
router.post('/read-all',       markAllRead);        // POST /api/v1/notifications/read-all
router.post('/push-token',     registerPushTokenValidation, savePushToken);
router.delete('/:id',          deleteNotification); // DELETE /api/v1/notifications/:id

export default router;
