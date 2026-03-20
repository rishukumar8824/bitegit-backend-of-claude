import { Request, Response, NextFunction } from 'express';
import { body, query, param, validationResult } from 'express-validator';
import prisma from '../config/database';

// Helper to safely get authenticated user id from request
const uid = (req: Request): string => (req as any).user.userId;

import { getOrCreateWallet }    from '../services/tron.service';
import { getOrCreateEvmWallet } from '../services/evm.service';
import {
  getUserBalances,
  requestWithdrawal,
  getDepositHistory,
  getWithdrawalHistory,
  addWhitelistAddress,
  getWhitelistAddresses,
  deleteWhitelistAddress,
  getLedgerHistory,
  internalTransfer,
} from '../services/wallet.service';
import { verifyPhoneOtp } from '../services/sms.service';
import {
  assertWithdrawalAllowed,
  clearWithdrawalFailures,
  recordFailedWithdrawalChallenge,
  registerWithdrawalRequest,
  SecurityViolationError,
} from '../services/security.service';
import { createNotification } from '../services/notification.service';
import { sendWithdrawalRequestedEmail } from '../services/email.service';
import { getClientIp } from '../utils/request';
import { safeLogAuditEvent } from '../services/audit.service';
import { evaluateWithdrawalRisk, flagWithdrawalForReview } from '../services/risk.service';
import { screenWithdrawalAddress } from '../services/aml.service';
import { assertStepUpVerified } from '../services/step-up.service';

// ─── Supported networks ───────────────────────────────────────────────────────

const SUPPORTED_NETWORKS  = ['TRC20', 'ERC20', 'BEP20'];
const SUPPORTED_CURRENCIES = ['USDT', 'TRX'];

const EVM_NETWORKS = ['ERC20', 'BEP20'];
const WITHDRAWAL_OTP_THRESHOLD = parseFloat(process.env.WITHDRAWAL_OTP_THRESHOLD || '250');

const NETWORK_INFO: Record<string, {
  name: string;
  nativeCoin: string;
  usdtContract: string;
  minDeposit: string;
  requiredConfs: number;
  depositNote: string;
}> = {
  TRC20: {
    name:         'TRON (TRC20)',
    nativeCoin:   'TRX',
    usdtContract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    minDeposit:   '1',
    requiredConfs: 1,
    depositNote:  'Send only USDT-TRC20 to this address. Do NOT send TRC10 or other tokens.',
  },
  ERC20: {
    name:         'Ethereum (ERC20)',
    nativeCoin:   'ETH',
    usdtContract: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    minDeposit:   '20',
    requiredConfs: 12,
    depositNote:  'Send only USDT-ERC20 to this address. ETH is required for gas — do NOT send ETH here.',
  },
  BEP20: {
    name:         'BNB Smart Chain (BEP20)',
    nativeCoin:   'BNB',
    usdtContract: '0x55d398326f99059fF775485246999027B3197955',
    minDeposit:   '5',
    requiredConfs: 15,
    depositNote:  'Send only USDT-BEP20 to this address. Do NOT send BNB or other tokens.',
  },
};

// ─── Validation helpers ───────────────────────────────────────────────────────

function validate(req: Request, res: Response): boolean {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    res.status(422).json({ success: false, code: 'VALIDATION_ERROR', errors: errors.array() });
    return false;
  }
  return true;
}

function securityError(res: Response, err: unknown) {
  if (err instanceof SecurityViolationError) {
    if (err.retryAfter) {
      res.setHeader('Retry-After', String(err.retryAfter));
    }
    res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return true;
  }
  return false;
}

function deriveRiskLevel(score: number) {
  if (score >= 85) return 'critical';
  if (score >= 65) return 'high';
  if (score >= 35) return 'medium';
  return 'low';
}

// ─── GET /wallet/networks ─────────────────────────────────────────────────────

export async function getNetworks(req: Request, res: Response, next: NextFunction) {
  try {
    // Fetch dynamic config from DB (if any overrides)
    const dbConfigs = await (require('../config/database').default).networkConfig.findMany();
    const configMap: Record<string, any> = {};
    for (const c of dbConfigs) configMap[c.network] = c;

    const networks = SUPPORTED_NETWORKS.map((net) => {
      const info   = NETWORK_INFO[net];
      const dbConf = configMap[net];
      return {
        network:       net,
        name:          info.name,
        nativeCoin:    info.nativeCoin,
        enabled:       dbConf ? dbConf.enabled : true,
        minDeposit:    dbConf ? dbConf.minDeposit.toString()  : info.minDeposit,
        minWithdraw:   dbConf ? dbConf.minWithdraw.toString() : (net === 'ERC20' ? '20' : net === 'BEP20' ? '5' : '10'),
        withdrawFee:   dbConf ? dbConf.withdrawFee.toString() : (net === 'ERC20' ? '5'  : net === 'BEP20' ? '0.5' : '1'),
        requiredConfs: dbConf ? dbConf.requiredConfs : info.requiredConfs,
        currencies:    ['USDT'],
      };
    });

    res.json({ success: true, data: networks });
  } catch (err) { next(err); }
}

// ─── GET /wallet/balances ─────────────────────────────────────────────────────

export async function getBalances(req: Request, res: Response, next: NextFunction) {
  try {
    const balances = await getUserBalances(uid(req));
    res.json({ success: true, data: balances });
  } catch (err) { next(err); }
}

// ─── GET /wallet/deposit-address ─────────────────────────────────────────────

export const getDepositAddressValidation = [
  query('currency').default('USDT').isIn(SUPPORTED_CURRENCIES).withMessage('Unsupported currency'),
  query('network').default('TRC20').isIn(SUPPORTED_NETWORKS).withMessage(`Unsupported network. Supported: ${SUPPORTED_NETWORKS.join(', ')}`),
];

export async function getDepositAddress(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { currency = 'USDT', network = 'TRC20' } = req.query as {
      currency?: string;
      network?:  string;
    };

    // Check network enabled
    const dbConf = await (require('../config/database').default).networkConfig.findUnique({
      where: { network },
    });
    if (dbConf && !dbConf.enabled) {
      res.status(503).json({
        success: false,
        code:    'NETWORK_DISABLED',
        message: `${network} deposits are currently disabled`,
      });
      return;
    }

    let walletAddress: string;

    if (network === 'TRC20') {
      const wallet = await getOrCreateWallet(uid(req), currency, network);
      walletAddress = wallet.address;
    } else if (EVM_NETWORKS.includes(network)) {
      const wallet = await getOrCreateEvmWallet(uid(req), currency, network);
      walletAddress = wallet.address;
    } else {
      res.status(400).json({ success: false, code: 'UNSUPPORTED_NETWORK', message: `Network ${network} not supported` });
      return;
    }

    const info = NETWORK_INFO[network];
    res.json({
      success: true,
      data: {
        currency,
        network,
        networkName:   info.name,
        address:       walletAddress,
        memo:          null,
        minDeposit:    dbConf?.minDeposit?.toString() ?? info.minDeposit,
        requiredConfs: dbConf?.requiredConfs ?? info.requiredConfs,
        contractAddress: info.usdtContract,
        note:          info.depositNote,
      },
    });
  } catch (err) { next(err); }
}

// ─── GET /wallet/deposits ─────────────────────────────────────────────────────

export async function getDeposits(req: Request, res: Response, next: NextFunction) {
  try {
    const page    = parseInt(req.query.page  as string) || 1;
    const limit   = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const network = req.query.network as string | undefined;
    const data    = await getDepositHistory(uid(req), page, limit, network);
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

// ─── GET /wallet/withdrawals ──────────────────────────────────────────────────

export async function getWithdrawals(req: Request, res: Response, next: NextFunction) {
  try {
    const page    = parseInt(req.query.page  as string) || 1;
    const limit   = Math.min(parseInt(req.query.limit as string) || 20, 100);
    const network = req.query.network as string | undefined;
    const data    = await getWithdrawalHistory(uid(req), page, limit, network);
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

// ─── POST /wallet/withdraw ────────────────────────────────────────────────────

export const withdrawValidation = [
  body('currency').isIn(SUPPORTED_CURRENCIES).withMessage('Unsupported currency'),
  body('network').isIn(SUPPORTED_NETWORKS).withMessage(`Unsupported network. Supported: ${SUPPORTED_NETWORKS.join(', ')}`),
  body('address').isString().trim().notEmpty().withMessage('Withdrawal address required'),
  body('amount').isFloat({ min: 0.000001 }).withMessage('Invalid amount'),
];

export async function withdraw(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { currency, network, address, amount } = req.body;
    const ip = getClientIp(req);
    const amountNum = Number(amount);

    try {
      await assertWithdrawalAllowed(uid(req), ip);
    } catch (err) {
      if (securityError(res, err)) return;
      throw err;
    }

    // Check network enabled
    const dbConf = await prisma.networkConfig.findUnique({
      where: { network },
    });
    if (dbConf && !dbConf.enabled) {
      res.status(503).json({
        success: false,
        code:    'NETWORK_DISABLED',
        message: `${network} withdrawals are currently disabled`,
      });
      return;
    }

    // Basic address format validation per network
    if (network === 'TRC20' && !address.startsWith('T')) {
      res.status(400).json({ success: false, code: 'INVALID_ADDRESS', message: 'TRC20 address must start with T' });
      return;
    }
    if ((network === 'ERC20' || network === 'BEP20') && !address.startsWith('0x')) {
      res.status(400).json({ success: false, code: 'INVALID_ADDRESS', message: `${network} address must start with 0x` });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: uid(req) },
      select: { email: true, phone: true, phoneVerified: true, kycLevel: true },
    });

    if (amountNum >= WITHDRAWAL_OTP_THRESHOLD) {
      const otp = String(req.body.otp || req.body.smsOtp || '').trim();
      if (!user?.phone || !user.phoneVerified) {
        res.status(403).json({
          success: false,
          code: 'PHONE_NOT_VERIFIED',
          message: 'High-value withdrawals require a verified phone number',
        });
        return;
      }
      if (!otp) {
        res.status(403).json({
          success: false,
          code: 'WITHDRAWAL_OTP_REQUIRED',
          message: `Withdrawals above ${WITHDRAWAL_OTP_THRESHOLD} ${currency} require SMS OTP confirmation`,
        });
        return;
      }

      const validOtp = await verifyPhoneOtp(user.phone, 'withdraw', otp);
      if (!validOtp) {
        await recordFailedWithdrawalChallenge(uid(req), ip);
        res.status(401).json({
          success: false,
          code: 'INVALID_WITHDRAWAL_OTP',
          message: 'Invalid or expired withdrawal OTP',
        });
        return;
      }
    }

    const [baseRiskAssessment, amlScreening] = await Promise.all([
      evaluateWithdrawalRisk({
        userId: uid(req),
        currency,
        network,
        address,
        amount: amountNum,
        ipAddress: ip,
      }),
      screenWithdrawalAddress({
        userId: uid(req),
        currency,
        network,
        address,
        amount: amountNum,
        ipAddress: ip,
      }),
    ]);

    const amlFailClosed = process.env.AML_FAIL_CLOSED === 'true';
    const amlReasons = amlScreening.status === 'review' || amlScreening.status === 'blocked'
      ? [
          `aml_status:${amlScreening.status}`,
          ...amlScreening.reasons.map((reason) => `aml:${reason}`),
        ]
      : amlScreening.status === 'error' && amlFailClosed
        ? ['aml_status:error', ...amlScreening.reasons.map((reason) => `aml:${reason}`)]
        : [];

    const combinedRiskScore = Math.max(
      baseRiskAssessment.score,
      amlScreening.status === 'blocked'
        ? Math.max(amlScreening.riskScore, 95)
        : amlScreening.status === 'review'
          ? Math.max(amlScreening.riskScore, 75)
          : amlScreening.riskScore
    );

    const riskAssessment = {
      ...baseRiskAssessment,
      score: combinedRiskScore,
      severity: deriveRiskLevel(combinedRiskScore),
      reasons: [...baseRiskAssessment.reasons, ...amlReasons],
      requiresReview:
        baseRiskAssessment.requiresReview ||
        amlScreening.status === 'review' ||
        amlScreening.status === 'blocked' ||
        (amlScreening.status === 'error' && amlFailClosed),
      amlScreening,
    };

    if (amountNum < riskAssessment.platformMinWithdrawal) {
      res.status(400).json({
        success: false,
        code: 'WITHDRAWAL_BELOW_PLATFORM_MINIMUM',
        message: `Minimum withdrawal allowed by platform policy is ${riskAssessment.platformMinWithdrawal} ${currency}`,
      });
      return;
    }

    if (riskAssessment.wouldExceedDailyPlatformLimit) {
      res.status(403).json({
        success: false,
        code: 'PLATFORM_WITHDRAWAL_LIMIT_EXCEEDED',
        message: `Daily platform withdrawal cap exceeded. 24h cap: ${riskAssessment.platformMaxWithdrawal} ${currency}.`,
      });
      return;
    }

    const result = await requestWithdrawal(uid(req), currency, network, address, amount.toString(), {
      riskScore: riskAssessment.score,
      riskLevel: riskAssessment.severity,
      riskReasons: riskAssessment.reasons,
      reviewRequired: riskAssessment.requiresReview,
    });
    await registerWithdrawalRequest(uid(req), ip);
    await clearWithdrawalFailures(uid(req), ip);

    if (riskAssessment.requiresReview && result.withdrawalId) {
      await flagWithdrawalForReview({
        userId: uid(req),
        withdrawalId: result.withdrawalId,
        ipAddress: ip,
        riskScore: riskAssessment.score,
        severity: riskAssessment.severity,
        reasons: riskAssessment.reasons,
        metadata: {
          currency,
          network,
          amount: amountNum,
          address,
          recentVolume24h: riskAssessment.recentVolume,
          recentWithdrawalCount24h: riskAssessment.recentCount,
          context: riskAssessment.context,
          amlScreening: riskAssessment.amlScreening,
        },
      });
    }

    await createNotification({
      userId: uid(req),
      type: 'withdrawal_requested',
      title: 'Withdrawal Requested',
      message: riskAssessment.requiresReview
        ? `${amountNum} ${currency} withdrawal submitted and flagged for manual review`
        : `${amountNum} ${currency} withdrawal submitted to ${address}`,
      data: {
        currency,
        network,
        amount: amountNum,
        address,
        withdrawalId: result.withdrawalId,
        reviewRequired: riskAssessment.requiresReview,
        riskLevel: riskAssessment.severity,
        amlScreening: riskAssessment.amlScreening,
      },
    }).catch(() => {});

    if (user?.email) {
      sendWithdrawalRequestedEmail(user.email, amount.toString(), currency, address).catch(() => {});
    }

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'withdrawal_requested',
      targetUserId: uid(req),
      entityType: 'withdrawal',
      entityId: result.withdrawalId,
      metadata: {
        currency,
        network,
        amount: amountNum,
        address,
        autoProcess: result.autoProcess,
        reviewRequired: riskAssessment.requiresReview,
        riskScore: riskAssessment.score,
        riskLevel: riskAssessment.severity,
        riskReasons: riskAssessment.reasons,
        amlScreening: riskAssessment.amlScreening,
      },
    });

    res.status(202).json({
      ...result,
      reviewRequired: riskAssessment.requiresReview,
      riskLevel: riskAssessment.severity,
    });
  } catch (err: any) {
    if (['Insufficient balance', 'Minimum withdrawal', 'Amount too small', 'Wallet account not found'].some(m => err.message?.includes(m))) {
      res.status(400).json({ success: false, code: 'WITHDRAWAL_ERROR', message: err.message });
    } else { next(err); }
  }
}

// ─── GET /wallet/fee-estimate ─────────────────────────────────────────────────

export async function getFeeEstimate(req: Request, res: Response, next: NextFunction) {
  try {
    const fees = [
      { network: 'TRC20', currency: 'USDT', withdrawFee: '1',   minWithdraw: '10', estimatedTime: '~1 min',  requiredConfs: 1  },
      { network: 'ERC20', currency: 'USDT', withdrawFee: '5',   minWithdraw: '20', estimatedTime: '~3 min',  requiredConfs: 12 },
      { network: 'BEP20', currency: 'USDT', withdrawFee: '0.5', minWithdraw: '5',  estimatedTime: '~30 sec', requiredConfs: 15 },
    ];

    // Override with DB config if present
    const dbConfigs = await (require('../config/database').default).networkConfig.findMany();
    for (const dbConf of dbConfigs) {
      const idx = fees.findIndex(f => f.network === dbConf.network);
      if (idx >= 0) {
        fees[idx].withdrawFee  = dbConf.withdrawFee.toString();
        fees[idx].minWithdraw  = dbConf.minWithdraw.toString();
        fees[idx].requiredConfs = dbConf.requiredConfs;
      }
    }

    res.json({ success: true, data: fees });
  } catch (err) { next(err); }
}

// ─── Whitelist: GET /wallet/whitelist ─────────────────────────────────────────

export async function listWhitelist(req: Request, res: Response, next: NextFunction) {
  try {
    const currency = req.query.currency as string | undefined;
    const list     = await getWhitelistAddresses(uid(req), currency);
    res.json({ success: true, data: list });
  } catch (err) { next(err); }
}

// ─── Whitelist: POST /wallet/whitelist ────────────────────────────────────────

export const addWhitelistValidation = [
  body('currency').isIn(SUPPORTED_CURRENCIES).withMessage('Unsupported currency'),
  body('network').isIn(SUPPORTED_NETWORKS).withMessage('Unsupported network'),
  body('address').isString().trim().notEmpty().withMessage('Address required'),
  body('label').optional().isString().trim().isLength({ max: 50 }),
];

export async function addToWhitelist(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { currency, network, address, label } = req.body;
    try {
      await assertStepUpVerified({
        userId: uid(req),
        ipAddress: getClientIp(req),
        action: 'whitelist_add',
        twoFaCode: req.body.twoFaCode || req.body.token,
        smsOtp: req.body.smsOtp || req.body.otp,
      });
    } catch (err) {
      if (securityError(res, err)) return;
      throw err;
    }

    const entry = await addWhitelistAddress(uid(req), currency, network, address, label);

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'whitelist_added',
      targetUserId: uid(req),
      entityType: 'whitelist_address',
      entityId: entry.id,
      metadata: {
        currency,
        network,
        address,
        label: label ?? null,
      },
    });

    res.status(201).json({ success: true, data: entry });
  } catch (err: any) {
    if (err.message === 'Address already whitelisted') {
      res.status(409).json({ success: false, code: 'DUPLICATE', message: err.message });
    } else { next(err); }
  }
}

// ─── Whitelist: DELETE /wallet/whitelist/:id ──────────────────────────────────

export async function removeFromWhitelist(req: Request, res: Response, next: NextFunction) {
  try {
    try {
      await assertStepUpVerified({
        userId: uid(req),
        ipAddress: getClientIp(req),
        action: 'whitelist_remove',
        twoFaCode: req.body?.twoFaCode || req.body?.token,
        smsOtp: req.body?.smsOtp || req.body?.otp,
      });
    } catch (err) {
      if (securityError(res, err)) return;
      throw err;
    }

    const result = await deleteWhitelistAddress(uid(req), req.params.id);

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'whitelist_removed',
      targetUserId: uid(req),
      entityType: 'whitelist_address',
      entityId: req.params.id,
      metadata: {
        currency: result.data.currency,
        network: result.data.network,
        address: result.data.address,
        label: result.data.label,
      },
    });

    res.json(result);
  } catch (err: any) {
    if (err.message === 'Not found') {
      res.status(404).json({ success: false, code: 'NOT_FOUND', message: 'Whitelist entry not found' });
    } else { next(err); }
  }
}

// ─── GET /wallet/ledger ───────────────────────────────────────────────────────

export async function getLedger(req: Request, res: Response, next: NextFunction) {
  try {
    const currency = req.query.currency as string | undefined;
    const page     = parseInt(req.query.page  as string) || 1;
    const limit    = Math.min(parseInt(req.query.limit as string) || 50, 200);
    const data     = await getLedgerHistory(uid(req), currency, page, limit);
    res.json({ success: true, ...data });
  } catch (err) { next(err); }
}

// ─── POST /wallet/transfer (internal) ────────────────────────────────────────

export const transferValidation = [
  body('toUserId').isUUID().withMessage('Invalid recipient userId'),
  body('currency').isIn(SUPPORTED_CURRENCIES).withMessage('Unsupported currency'),
  body('network').isIn(SUPPORTED_NETWORKS).withMessage('Unsupported network'),
  body('amount').isFloat({ min: 0.000001 }).withMessage('Invalid amount'),
];

export async function transfer(req: Request, res: Response, next: NextFunction) {
  if (!validate(req, res)) return;
  try {
    const { toUserId, currency, network, amount } = req.body;
    if (toUserId === uid(req)) {
      res.status(400).json({ success: false, code: 'INVALID_RECIPIENT', message: 'Cannot transfer to yourself' });
      return;
    }
    const result = await internalTransfer(uid(req), toUserId, currency, network, amount.toString());

    await safeLogAuditEvent({
      req,
      category: 'wallet',
      action: 'internal_transfer_sent',
      targetUserId: toUserId,
      entityType: 'transfer',
      metadata: {
        currency,
        network,
        amount: Number(amount),
        toUserId,
      },
    });

    res.json(result);
  } catch (err: any) {
    if (err.message?.includes('Insufficient')) {
      res.status(400).json({ success: false, code: 'INSUFFICIENT_BALANCE', message: err.message });
    } else { next(err); }
  }
}
