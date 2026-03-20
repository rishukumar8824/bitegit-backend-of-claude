import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import path from 'path';
import { createServer } from 'http';
import { Server as SocketIOServer } from 'socket.io';

dotenv.config();

import authRoutes         from './routes/auth.routes';
import walletRoutes       from './routes/wallet.routes';
import marketRoutes       from './routes/market.routes';
import orderRoutes        from './routes/order.routes';
import adminRoutes        from './routes/admin.routes';
import referralRoutes     from './routes/referral.routes';
import futuresRoutes      from './routes/futures.routes';
import portfolioRoutes    from './routes/portfolio.routes';
import earnRoutes         from './routes/earn.routes';
import copyRoutes         from './routes/copy.routes';
import vipRoutes          from './routes/vip.routes';
import launchpadRoutes    from './routes/launchpad.routes';
import competitionRoutes  from './routes/competition.routes';
import kycRoutes          from './routes/kyc.routes';
import notificationRoutes from './routes/notification.routes';
import p2pRoutes          from './routes/p2p.routes';
import ratingRoutes       from './routes/rating.routes';
import priceAlertRoutes   from './routes/price-alert.routes';
import supportRoutes      from './routes/support.routes';
import { errorHandler }   from './middleware/errorHandler';
import { blockBlockedCountries } from './middleware/blockedCountry';
import { blockBlockedIps } from './middleware/blockedIp';
import { requestMonitor } from './middleware/requestMonitor';
import prisma             from './config/database';
import { startSimulatedFeed, startRealFeed } from './services/market.service';
import { generalLimiter, authLimiter }       from './middleware/rateLimit';
import { startLiquidationEngine, startFundingEngine } from './services/futures.engine';
import { startP2pSweeper } from './services/p2p.service';
import { initializeMatchingEngine } from './services/matching.engine';
import { startEarnPayoutWorker } from './services/earn.queue';
import { startPriceAlertWorker } from './services/price-alert.service';
import { startP2pEscrowMonitor } from './services/p2p-escrow.service';
import { warmBlockedIpCache } from './services/risk.service';

const app = express();
const httpServer = createServer(app);

if (process.env.TRUST_PROXY_HEADERS === 'true') {
  app.set('trust proxy', 1);
}

// Socket.IO
const io = new SocketIOServer(httpServer, {
  cors: { origin: process.env.FRONTEND_URL || '*', methods: ['GET', 'POST'] },
});

// Middleware
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.tailwindcss.com", "https://cdn.jsdelivr.net", "https://cdn.socket.io"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com", "https://cdn.tailwindcss.com", "https://cdn.jsdelivr.net"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdn.jsdelivr.net"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "ws:", "wss:", "https:"],
    },
  },
}));
app.use(cors({ origin: process.env.FRONTEND_URL || '*', credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(morgan('dev'));
app.use(generalLimiter);

// Request ID
app.use((req, res, next) => {
  req.headers['x-request-id'] = req.headers['x-request-id'] || `req_${Date.now()}`;
  next();
});
app.use(requestMonitor);
app.use(blockBlockedCountries);
app.use(blockBlockedIps);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'BITEGIT Backend', ts: Date.now() });
});

// ─── Admin Panel Static Files ──────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, '../public'), {
  setHeaders: (res) => {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
}));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, '../public/admin-login.html')));

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/v1/auth',          authLimiter, authRoutes);
app.use('/api/v1/wallet',        walletRoutes);
app.use('/api/v1/market',        marketRoutes);
app.use('/api/v1/orders',        orderRoutes);
app.use('/api/v1/admin',         adminRoutes);
app.use('/api/v1/referral',      referralRoutes);
app.use('/api/v1/futures',       futuresRoutes);
app.use('/api/v1/portfolio',     portfolioRoutes);
app.use('/api/v1/earn',          earnRoutes);
app.use('/api/v1/copy',          copyRoutes);
app.use('/api/v1/vip',           vipRoutes);
app.use('/api/v1/launchpad',     launchpadRoutes);
app.use('/api/v1/competitions',  competitionRoutes);
app.use('/api/v1/kyc',           kycRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/price-alerts',  priceAlertRoutes);
app.use('/api/v1/p2p',           p2pRoutes);
app.use('/api/v1/p2p',           ratingRoutes);
app.use('/api/v1/support',       supportRoutes);

// 404
app.use((req, res) => {
  res.status(404).json({ success: false, code: 'NOT_FOUND', message: `Route ${req.method} ${req.path} not found` });
});

// Error handler
app.use(errorHandler);

async function authorizeSocket(socket: any, token?: string) {
  if (!token) return;

  try {
    const { verifyAccessToken } = require('./utils/jwt');
    const payload = verifyAccessToken(token);
    socket.join(`user:${payload.userId}`);

    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      select: { role: true },
    });

    if (user?.role === 'admin' || user?.role === 'superadmin') {
      socket.join('admin');
    }

    socket.emit('auth:ok', { userId: payload.userId, role: user?.role || 'user' });
  } catch {
    socket.emit('auth:error', { message: 'Invalid token' });
  }
}

// WebSocket
io.on('connection', (socket) => {
  console.log(`🔌 Client connected: ${socket.id}`);

  authorizeSocket(
    socket,
    socket.handshake.auth?.token ||
      (typeof socket.handshake.headers.authorization === 'string'
        ? socket.handshake.headers.authorization.replace(/^Bearer\s+/i, '')
        : undefined)
  ).catch(() => {});

  // Market subscriptions
  socket.on('subscribe', (topics: string[]) => {
    topics.forEach((topic) => {
      socket.join(topic);
      console.log(`📡 ${socket.id} subscribed to ${topic}`);
    });
  });

  socket.on('unsubscribe', (topics: string[]) => {
    topics.forEach((topic) => socket.leave(topic));
  });

  // User room (for wallet events, order updates, notifications)
  socket.on('auth', (token: string) => {
    authorizeSocket(socket, token).catch(() => {});
  });

  socket.on('disconnect', () => console.log(`🔌 Client disconnected: ${socket.id}`));
});

// ─── Background Services ──────────────────────────────────────────────────────

if (process.env.NODE_ENV !== 'test') {
  warmBlockedIpCache().catch((err) => console.error('Blocked IP cache warm error:', err));

  // Hydrate matching engine from DB (load open limit orders into memory)
  initializeMatchingEngine().catch(err => console.error('Engine init error:', err));

  // Market price feed
  if (process.env.NODE_ENV === 'production' || process.env.USE_REAL_FEED === 'true') {
    startRealFeed();
  } else {
    startSimulatedFeed();
  }

  // Perpetual futures engines
  startLiquidationEngine();
  startFundingEngine();

  // P2P payment timeout sweeper
  startP2pSweeper();
  startP2pEscrowMonitor();

  // Earn / staking APY payouts
  startEarnPayoutWorker().catch((err) => console.error('Earn worker init error:', err));
  startPriceAlertWorker();
}

// ─── TRON (TRC20) on-chain services ───────────────────────────────────────────
if (process.env.NODE_ENV === 'production' || process.env.TRON_FULL_HOST) {
  import('./services/tron.service').then(({ startDepositPoller, startWithdrawalProcessor, startWithdrawalConfirmationMonitor, startFundsSweeper }) => {
    startDepositPoller();                 // scan chain every 15s for new deposits
    startWithdrawalProcessor();           // auto-broadcast approved withdrawals every 30s
    startWithdrawalConfirmationMonitor(); // watch broadcast txs for confirmation every 20s
    startFundsSweeper();                  // sweep user wallets to hot wallet hourly
    console.log('⛓️  TRC20 on-chain workers started');
  });
}

// ─── EVM (ERC20 / BEP20) on-chain services ────────────────────────────────────
import('./services/evm.service').then(({
  startEvmDepositPoller,
  startEvmWithdrawalProcessor,
  startEvmWithdrawalConfirmationMonitor,
  startEvmFundsSweeper,
}) => {
  const evmNetworks: string[] = [];

  if (process.env.ETH_RPC_URL) {
    evmNetworks.push('ERC20');
  }
  if (process.env.BSC_RPC_URL) {
    evmNetworks.push('BEP20');
  }

  for (const network of evmNetworks) {
    startEvmDepositPoller(network);               // scan for USDT transfers every 15s
    startEvmWithdrawalProcessor(network);         // auto-broadcast approved withdrawals every 30s
    startEvmWithdrawalConfirmationMonitor(network); // confirm broadcast txs every 20s
    startEvmFundsSweeper(network);                // sweep to hot wallet every hour
  }

  if (evmNetworks.length > 0) {
    console.log(`⛓️  EVM on-chain workers started for: ${evmNetworks.join(', ')}`);
  } else {
    console.log('⚠️  No EVM networks configured. Set ETH_RPC_URL and/or BSC_RPC_URL to enable ERC20/BEP20.');
  }
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`\n🚀 BITEGIT Backend running on http://localhost:${PORT}`);
  console.log(`📊 Health check: http://localhost:${PORT}/health`);
  console.log(`🔐 Auth API:     http://localhost:${PORT}/api/v1/auth`);
  console.log(`📈 Futures API:  http://localhost:${PORT}/api/v1/futures`);
  console.log(`💼 Portfolio:    http://localhost:${PORT}/api/v1/portfolio\n`);
});

export { io };
