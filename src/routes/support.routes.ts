import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import {
  createConversationValidation,
  createMyConversation,
  getMyConversationDetail,
  getMyConversations,
  sendMyConversationMessage,
  sendSupportMessageValidation,
} from '../controllers/support.controller';

const router = Router();

router.use(authenticate);

router.get('/conversations', getMyConversations);
router.post('/conversations', createConversationValidation, createMyConversation);
router.get('/conversations/:id', getMyConversationDetail);
router.post('/conversations/:id/messages', sendSupportMessageValidation, sendMyConversationMessage);

export default router;
