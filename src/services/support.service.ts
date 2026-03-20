import prisma from '../config/database';
import { io } from '../server';
import { createNotification } from './notification.service';

type CreateConversationInput = {
  subject?: string;
  category?: string;
  priority?: string;
  message: string;
};

async function emitConversationEvent(userId: string, payload: Record<string, any>) {
  io.to(`user:${userId}`).emit('support:message', payload);
  io.to('admin').emit('support:message', payload);
}

export async function listUserConversations(userId: string) {
  return prisma.supportConversation.findMany({
    where: { userId },
    include: {
      messages: {
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
    orderBy: { lastMessageAt: 'desc' },
  });
}

export async function getUserConversation(userId: string, conversationId: string) {
  return prisma.supportConversation.findFirst({
    where: { id: conversationId, userId },
    include: {
      messages: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });
}

export async function createConversation(userId: string, input: CreateConversationInput) {
  const conversation = await prisma.supportConversation.create({
    data: {
      userId,
      subject: input.subject?.trim() || 'Support Request',
      category: input.category?.trim().toLowerCase() || 'general',
      priority: input.priority?.trim().toLowerCase() || 'medium',
      status: 'open',
      messages: {
        create: {
          senderId: userId,
          senderRole: 'user',
          content: input.message.trim(),
        },
      },
    },
    include: {
      messages: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });

  await emitConversationEvent(userId, {
    conversationId: conversation.id,
    message: conversation.messages[0],
  });

  return conversation;
}

export async function sendUserSupportMessage(userId: string, conversationId: string, content: string) {
  const conversation = await prisma.supportConversation.findFirst({
    where: { id: conversationId, userId },
  });
  if (!conversation) {
    throw new Error('SUPPORT_CONVERSATION_NOT_FOUND');
  }

  const message = await prisma.supportMessage.create({
    data: {
      conversationId,
      senderId: userId,
      senderRole: 'user',
      content: content.trim(),
    },
  });

  await prisma.supportConversation.update({
    where: { id: conversationId },
    data: {
      lastMessageAt: new Date(),
      status: conversation.status === 'closed' ? 'open' : conversation.status,
    },
  });

  await emitConversationEvent(userId, {
    conversationId,
    message,
  });

  return message;
}

export async function listAdminConversations(status?: string) {
  return prisma.supportConversation.findMany({
    where: status ? { status } : undefined,
    include: {
      user: {
        select: {
          id: true,
          email: true,
          kycLevel: true,
          vipLevel: true,
        },
      },
      messages: {
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
    orderBy: [{ status: 'asc' }, { lastMessageAt: 'desc' }],
  });
}

export async function getAdminConversation(conversationId: string) {
  return prisma.supportConversation.findUnique({
    where: { id: conversationId },
    include: {
      user: {
        select: {
          id: true,
          email: true,
          kycLevel: true,
          vipLevel: true,
        },
      },
      messages: {
        orderBy: { createdAt: 'asc' },
      },
    },
  });
}

export async function sendAdminSupportMessage(adminId: string, conversationId: string, content: string) {
  const conversation = await prisma.supportConversation.findUnique({
    where: { id: conversationId },
    select: { id: true, userId: true, status: true },
  });
  if (!conversation) {
    throw new Error('SUPPORT_CONVERSATION_NOT_FOUND');
  }

  const message = await prisma.supportMessage.create({
    data: {
      conversationId,
      senderId: adminId,
      senderRole: 'admin',
      content: content.trim(),
    },
  });

  await prisma.supportConversation.update({
    where: { id: conversationId },
    data: {
      status: 'open',
      lastMessageAt: new Date(),
    },
  });

  await createNotification({
    userId: conversation.userId,
    type: 'support_message',
    title: 'Support Reply',
    message: content.trim(),
    data: { conversationId },
  });

  await emitConversationEvent(conversation.userId, {
    conversationId,
    message,
  });

  return message;
}

export async function updateSupportConversationStatus(conversationId: string, status: string) {
  return prisma.supportConversation.update({
    where: { id: conversationId },
    data: { status },
  });
}
