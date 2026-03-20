import prisma from '../config/database';

type PushPayload = {
  title: string;
  body: string;
  data?: Record<string, any>;
};

function isExpoPushToken(token: string) {
  return token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[');
}

export async function registerPushToken(userId: string, token: string, platform: string) {
  if (!isExpoPushToken(token)) {
    throw new Error('Unsupported push token format');
  }

  return prisma.pushToken.upsert({
    where: { token },
    create: {
      userId,
      token,
      platform,
      active: true,
      lastUsedAt: new Date(),
    },
    update: {
      userId,
      platform,
      active: true,
      lastUsedAt: new Date(),
    },
  });
}

export async function deactivatePushToken(token: string) {
  await prisma.pushToken.updateMany({
    where: { token },
    data: { active: false },
  });
}

export async function sendPushToUser(userId: string, payload: PushPayload) {
  const tokens = await prisma.pushToken.findMany({
    where: { userId, active: true },
    select: { token: true },
  });

  if (tokens.length === 0) return { delivered: 0 };

  const messages = tokens.map((item) => ({
    to: item.token,
    sound: 'default',
    title: payload.title,
    body: payload.body,
    data: payload.data ?? {},
  }));

  const response = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(messages),
  });

  if (!response.ok) {
    throw new Error(`Push send failed with status ${response.status}`);
  }

  const json: any = await response.json();
  const results: any[] = json.data || [];

  await Promise.all(results.map(async (item, index) => {
    if (item?.status === 'error' && item?.details?.error === 'DeviceNotRegistered') {
      await deactivatePushToken(messages[index].to);
    }
  }));

  return { delivered: messages.length };
}
