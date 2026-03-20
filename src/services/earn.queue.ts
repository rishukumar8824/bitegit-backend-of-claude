import { Queue, Worker } from 'bullmq';
import { processDueEarnPayouts } from './earn.service';

const redisUrl = new URL(process.env.REDIS_URL || 'redis://localhost:6379');
const connection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port || 6379),
  username: redisUrl.username || undefined,
  password: redisUrl.password || undefined,
  maxRetriesPerRequest: null as null,
  ...(redisUrl.protocol === 'rediss:' ? { tls: {} } : {}),
};

const queueName = 'earn-daily-payouts';
const queue = new Queue(queueName, { connection });

let started = false;

export async function startEarnPayoutWorker() {
  if (started) return;
  started = true;

  const worker = new Worker(
    queueName,
    async () => {
      const result = await processDueEarnPayouts();
      console.log(`💰 Earn payout run complete (${result.processed} payouts)`);
      return result;
    },
    { connection },
  );

  worker.on('error', (err) => {
    console.error('💰 Earn payout worker error:', err);
  });

  await queue.add(
    'daily-earn-payouts',
    {},
    {
      jobId: 'daily-earn-payouts',
      repeat: {
        pattern: process.env.EARN_PAYOUT_CRON || '5 0 * * *',
      },
      removeOnComplete: true,
      removeOnFail: 10,
    },
  );

  await queue.add(
    'earn-payout-catchup',
    {},
    {
      removeOnComplete: true,
      removeOnFail: 10,
    },
  );

  console.log('💰 Earn payout worker started');
}
