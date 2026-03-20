import { Request, Response, NextFunction } from 'express';
import { body, validationResult } from 'express-validator';
import {
  createConversation,
  getAdminConversation,
  getUserConversation,
  listAdminConversations,
  listUserConversations,
  sendAdminSupportMessage,
  sendUserSupportMessage,
  updateSupportConversationStatus,
} from '../services/support.service';

const uid = (req: Request): string => (req as any).user.userId;

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

export const createConversationValidation = [
  body('subject').optional().isString().trim().isLength({ max: 100 }),
  body('category').optional().isString().trim().isLength({ max: 30 }),
  body('priority').optional().isString().trim().isLength({ max: 20 }),
  body('message').isString().trim().isLength({ min: 1, max: 2000 }),
];

export const sendSupportMessageValidation = [
  body('message').isString().trim().isLength({ min: 1, max: 2000 }),
];

export const updateSupportStatusValidation = [
  body('status').isIn(['open', 'pending', 'resolved', 'closed']),
];

export async function getMyConversations(req: Request, res: Response, next: NextFunction) {
  try {
    const items = await listUserConversations(uid(req));
    res.json({ success: true, items });
  } catch (err) {
    next(err);
  }
}

export async function createMyConversation(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await createConversation(uid(req), {
      subject: req.body.subject,
      category: req.body.category,
      priority: req.body.priority,
      message: req.body.message,
    });
    res.status(201).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function getMyConversationDetail(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getUserConversation(uid(req), req.params.id);
    if (!data) {
      res.status(404).json({ success: false, code: 'SUPPORT_CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function sendMyConversationMessage(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await sendUserSupportMessage(uid(req), req.params.id, req.body.message);
    res.status(201).json({ success: true, data });
  } catch (err: any) {
    if (err.message === 'SUPPORT_CONVERSATION_NOT_FOUND') {
      res.status(404).json({ success: false, code: 'SUPPORT_CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
      return;
    }
    next(err);
  }
}

export async function adminListSupportConversations(req: Request, res: Response, next: NextFunction) {
  try {
    const items = await listAdminConversations(req.query.status as string | undefined);
    res.json({ success: true, items });
  } catch (err) {
    next(err);
  }
}

export async function adminGetSupportConversation(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getAdminConversation(req.params.id);
    if (!data) {
      res.status(404).json({ success: false, code: 'SUPPORT_CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
      return;
    }
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

export async function adminSendSupportMessage(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await sendAdminSupportMessage(uid(req), req.params.id, req.body.message);
    res.status(201).json({ success: true, data });
  } catch (err: any) {
    if (err.message === 'SUPPORT_CONVERSATION_NOT_FOUND') {
      res.status(404).json({ success: false, code: 'SUPPORT_CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
      return;
    }
    next(err);
  }
}

export async function adminUpdateSupportStatus(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;

  try {
    const data = await updateSupportConversationStatus(req.params.id, req.body.status);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
}
