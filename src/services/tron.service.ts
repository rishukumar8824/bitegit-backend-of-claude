import { TronWeb } from 'tronweb';
import * as bip39 from 'bip39';
import HDKey from 'hdkey';
import prisma from '../config/database';
import redis from '../config/redis';
import { io } from '../server';
import {
  sendDepositDetectedEmail,
  sendDepositCreditedEmail,
  sendWithdrawalProcessedEmail,
  sendWithdrawalRejectedEmail,
} from './email.service';

// ─── Config ───────────────────────────────────────────────────────────────────

const TRON_FULL_HOST   = process.env.TRON_FULL_HOST   || 'https://api.trongrid.io';
const TRON_API_KEY     = process.env.TRON_API_KEY     || '';
const MASTER_MNEMONIC  = process.env.HD_MNEMONIC      || '';
const USDT_CONTRACT    = process.env.USDT_TRC20_CONTRACT || 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const REQUIRED_CONFS   = 1;

// Auto-approval: withdrawals under this limit auto-broadcast, above require admin
const AUTO_APPROVE_LIMIT = parseFloat(process.env.AUTO_APPROVE_LIMIT || '500'); // USDT

// Minimum deposit amount to accept (ignore dust)
const MIN_DEPOSIT_AMOUNT = 0.000001;

// Minimum balance in user wallet to trigger sweep to hot wallet
const MIN_SWEEP_AMOUNT = 1; // USDT

const TRON_HEADERS: Record<string, string> = TRON_API_KEY ? { 'TRON-PRO-API-KEY': TRON_API_KEY } : {};

// ─── TronWeb ──────────────────────────────────────────────────────────────────

export function getTronWeb(): TronWeb {
  return new TronWeb({
    fullHost: TRON_FULL_HOST,
    headers:  TRON_HEADERS,
    privateKey: '01',
  });
}

function getSignedTronWeb(privateKey: string): TronWeb {
  return new TronWeb({
    fullHost: TRON_FULL_HOST,
    headers: TRON_HEADERS,
    privateKey,
  });
}

// ─── HD Wallet Address Derivation (BIP44 TRC20) ───────────────────────────────
// Path: m/44'/195'/0'/0/{index}

export async function deriveAddress(index: number): Promise<{ address: string; privateKey: string }> {
  if (!MASTER_MNEMONIC) throw new Error('HD_MNEMONIC not configured');

  const seed  = await bip39.mnemonicToSeed(MASTER_MNEMONIC);
  const root  = HDKey.fromMasterSeed(seed);
  const child = root.derive(`m/44'/195'/0'/0/${index}`);
  if (!child.privateKey) throw new Error('Key derivation failed');

  const privHex = child.privateKey.toString('hex');
  const address = getTronWeb().address.fromPrivateKey(privHex) as string;

  return { address, privateKey: privHex };
}

// ─── Get or create wallet account for user ────────────────────────────────────

export async function getOrCreateWallet(
  userId: string,
  currency: string = 'USDT',
  network: string  = 'TRC20'
) {
  const existing = await prisma.walletAccount.findUnique({
    where: { userId_currency_network: { userId, currency, network } },
  });
  if (existing) return existing;

  // Globally unique HD index per network
  const count   = await prisma.walletAccount.count({ where: { network } });
  const { address } = await deriveAddress(count);

  return prisma.walletAccount.create({
    data: { userId, currency, network, address, hdIndex: count },
  });
}

// ─── On-chain balance queries ─────────────────────────────────────────────────

export async function getOnChainUSDTBalance(address: string): Promise<string> {
  try {
    const tronWeb  = getTronWeb();
    const contract = await tronWeb.contract().at(USDT_CONTRACT);
    const bal      = await contract.balanceOf(address).call();
    return (BigInt(bal.toString()) / BigInt(1_000_000)).toString();
  } catch {
    return '0';
  }
}

export async function getOnChainTRXBalance(address: string): Promise<number> {
  try {
    const tronWeb = getTronWeb();
    const bal = await tronWeb.trx.getBalance(address);
    return bal / 1_000_000; // Sun → TRX
  } catch {
    return 0;
  }
}

// ─── Hot Wallet ───────────────────────────────────────────────────────────────
// Index 0 is always the exchange hot wallet (sends withdrawals)

const HOT_WALLET_INDEX = 0;

export async function getHotWallet(): Promise<{ address: string; privateKey: string }> {
  return deriveAddress(HOT_WALLET_INDEX);
}

export async function getHotWalletBalance(): Promise<{ usdt: number; trx: number }> {
  const { address } = await getHotWallet();
  const [usdt, trx] = await Promise.all([
    getOnChainUSDTBalance(address),
    getOnChainTRXBalance(address),
  ]);
  return { usdt: parseFloat(usdt), trx };
}

// ═══════════════════════════════════════════════════════════════════════════════
// AUTO DEPOSIT SYSTEM
// ═══════════════════════════════════════════════════════════════════════════════

const DEPOSIT_POLL_MS = 15_000; // 15 seconds
let depositPollerRunning = false;

export async function startDepositPoller() {
  if (depositPollerRunning) return;
  depositPollerRunning = true;
  console.log('🔄 Deposit poller started (every 15s)');

  // Run immediately, then on interval
  await pollDeposits();
  setInterval(pollDeposits, DEPOSIT_POLL_MS);
}

async function pollDeposits() {
  try {
    await Promise.all([
      updatePendingDeposits(),   // check confirmation counts
      scanNewDeposits(),         // scan chain for new incoming TRC20 txs
    ]);
  } catch (err) {
    console.error('Deposit poller error:', err);
  }
}

// ─── Scan TronGrid API for new TRC20 transfers to our addresses ───────────────

async function scanNewDeposits() {
  const wallets = await prisma.walletAccount.findMany({
    where:  { network: 'TRC20' },
    select: { id: true, userId: true, address: true, currency: true },
  });

  if (wallets.length === 0) return;

  for (const wallet of wallets) {
    try {
      const cacheKey     = `tron:scan:${wallet.address}`;
      const lastScan     = await redis.get(cacheKey);
      const minTimestamp = lastScan
        ? parseInt(lastScan)
        : Date.now() - 24 * 60 * 60 * 1000; // 24h lookback on first scan

      const url  = `${TRON_FULL_HOST}/v1/accounts/${wallet.address}/transactions/trc20`
        + `?only_to=true&contract_address=${USDT_CONTRACT}&min_timestamp=${minTimestamp}&limit=20`;

      const resp = await fetch(url, { headers: TRON_HEADERS });
      if (!resp.ok) continue;

      const data: any = await resp.json();
      const txs: any[] = data.data || [];

      for (const tx of txs) {
        const txHash = tx.transaction_id;

        // Skip if already recorded
        const exists = await prisma.deposit.findUnique({ where: { txHash } });
        if (exists) continue;

        const rawValue = tx.value || '0';
        const amount   = (BigInt(rawValue) / BigInt(1_000_000)).toString();

        // Ignore dust deposits
        if (parseFloat(amount) < MIN_DEPOSIT_AMOUNT) continue;

        const deposit = await prisma.deposit.create({
          data: {
            userId:         wallet.userId,
            walletAccountId: wallet.id,
            currency:       'USDT',
            network:        'TRC20',
            txHash,
            fromAddress:    tx.from,
            toAddress:      wallet.address,
            amount,
            confirmations:  0,
            requiredConfs:  REQUIRED_CONFS,
            status:         'pending',
            blockTime:      new Date(tx.block_timestamp),
          },
        });

        console.log(`💰 New deposit: ${amount} USDT → ${wallet.address.slice(0, 12)}... [tx: ${txHash.slice(0, 16)}...]`);

        // WebSocket notify
        io.to(`user:${wallet.userId}`).emit('deposit:detected', {
          depositId: deposit.id,
          currency:  'USDT',
          network:   'TRC20',
          amount,
          status:    'pending',
          txHash,
        });

        // Email notify
        const user = await prisma.user.findUnique({
          where:  { id: wallet.userId },
          select: { email: true },
        });
        if (user) {
          sendDepositDetectedEmail(user.email, amount, 'USDT', txHash).catch(() => {});
        }
      }

      // Update last scan timestamp
      await redis.set(cacheKey, Date.now().toString(), 'EX', 86400);
    } catch (err) {
      // Per-wallet errors don't stop the whole scan
    }
  }
}

// ─── Check confirmation counts on pending deposits ────────────────────────────

async function updatePendingDeposits() {
  const pending = await prisma.deposit.findMany({
    where: { status: { in: ['pending', 'confirming'] } },
  });
  if (pending.length === 0) return;

  const tronWeb = getTronWeb();

  let currentBlock: any;
  try {
    currentBlock = await tronWeb.trx.getCurrentBlock();
  } catch {
    return; // RPC unavailable
  }
  const currentNum = currentBlock?.block_header?.raw_data?.number ?? 0;

  for (const dep of pending) {
    try {
      const txInfo = await tronWeb.trx.getTransactionInfo(dep.txHash);
      if (!txInfo || !txInfo.blockNumber) continue;

      const confs = currentNum - txInfo.blockNumber;

      if (confs >= REQUIRED_CONFS) {
        await creditDeposit(dep.id);
      } else {
        await prisma.deposit.update({
          where: { id: dep.id },
          data:  { confirmations: confs, status: 'confirming' },
        });
      }
    } catch { /* skip per-tx errors */ }
  }
}

// ─── Credit a confirmed deposit to user balance ───────────────────────────────

async function creditDeposit(depositId: string) {
  await prisma.$transaction(async (tx) => {
    const dep = await tx.deposit.findUnique({
      where:   { id: depositId },
      include: { walletAccount: true, user: { select: { email: true } } },
    });
    if (!dep || dep.status === 'credited') return;

    const balanceBefore = Number(dep.walletAccount.balance);
    const newBalance    = balanceBefore + Number(dep.amount);

    await tx.walletAccount.update({
      where: { id: dep.walletAccountId },
      data:  { balance: newBalance },
    });

    await tx.deposit.update({
      where: { id: depositId },
      data:  { status: 'credited', creditedAt: new Date(), confirmations: REQUIRED_CONFS },
    });

    await tx.ledgerEntry.create({
      data: {
        userId:       dep.userId,
        currency:     dep.currency,
        type:         'deposit',
        amount:       dep.amount,
        balanceBefore,
        balanceAfter: newBalance,
        refType:      'deposit',
        refId:        dep.id,
        depositId:    dep.id,
        note:         `Deposit confirmed: ${dep.txHash}`,
      },
    });

    console.log(`✅ Credited ${dep.amount} USDT to user ${dep.userId}`);

    // WebSocket notify
    io.to(`user:${dep.userId}`).emit('deposit:credited', {
      depositId,
      currency:   dep.currency,
      amount:     dep.amount.toString(),
      newBalance,
    });

    // Email notify
    if ((dep as any).user?.email) {
      sendDepositCreditedEmail(
        (dep as any).user.email,
        dep.amount.toString(),
        dep.currency,
        newBalance.toString()
      ).catch(() => {});
    }
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// AUTO WITHDRAWAL SYSTEM
// ═══════════════════════════════════════════════════════════════════════════════

const WITHDRAWAL_POLL_MS   = 30_000;  // 30 seconds
const CONFIRMATION_POLL_MS = 20_000;  // 20 seconds
let withdrawalProcessorRunning = false;
let confirmationMonitorRunning = false;

export async function startWithdrawalProcessor() {
  if (withdrawalProcessorRunning) return;
  withdrawalProcessorRunning = true;
  console.log('🚀 Auto withdrawal processor started (every 30s)');

  await processApprovedWithdrawals();
  setInterval(processApprovedWithdrawals, WITHDRAWAL_POLL_MS);
}

export async function startWithdrawalConfirmationMonitor() {
  if (confirmationMonitorRunning) return;
  confirmationMonitorRunning = true;
  console.log('🔍 Withdrawal confirmation monitor started (every 20s)');

  await monitorBroadcastWithdrawals();
  setInterval(monitorBroadcastWithdrawals, CONFIRMATION_POLL_MS);
}

// ─── Step 1: Auto-approve pending withdrawals under limit ─────────────────────

async function processApprovedWithdrawals() {
  try {
    // Find pending withdrawals eligible for auto-processing
    const pending = await prisma.withdrawal.findMany({
      where:   { status: 'pending' },
      include: { user: { select: { email: true, kycLevel: true } } },
      orderBy: { requestedAt: 'asc' },
    });

    if (pending.length === 0) return;

    // Check hot wallet balance once
    let hotBalance = { usdt: 0, trx: 0 };
    try {
      hotBalance = await getHotWalletBalance();
    } catch {
      console.warn('⚠️  Cannot check hot wallet balance — skipping withdrawal run');
      return;
    }

    console.log(`💼 Hot wallet: ${hotBalance.usdt.toFixed(2)} USDT | ${hotBalance.trx.toFixed(2)} TRX`);

    // Warn if TRX is low (needed for gas)
    if (hotBalance.trx < 50) {
      console.warn(`⚠️  Hot wallet TRX low: ${hotBalance.trx} TRX — need TRX for gas fees`);
      io.to('admin').emit('alert:hot_wallet_low_trx', { trx: hotBalance.trx });
    }

    let remainingHotBalance = hotBalance.usdt;

    for (const withdrawal of pending) {
      const amount    = parseFloat(withdrawal.netAmount.toString());
      const totalAmt  = parseFloat(withdrawal.amount.toString());
      const userKyc   = (withdrawal.user as any)?.kycLevel ?? 0;

      // KYC check: require at least basic KYC for withdrawals
      if (userKyc < 1) {
        console.log(`⛔ Withdrawal ${withdrawal.id} — user KYC level too low (${userKyc}). Requires level 1.`);
        await prisma.withdrawal.update({
          where: { id: withdrawal.id },
          data:  {
            status:          'failed',
            rejectionReason: 'KYC verification required for withdrawals',
          },
        });

        // Unfreeze funds
        await prisma.walletAccount.update({
          where: { id: withdrawal.walletAccountId },
          data:  { frozen: { decrement: totalAmt } },
        });

        if ((withdrawal.user as any)?.email) {
          sendWithdrawalRejectedEmail(
            (withdrawal.user as any).email,
            withdrawal.amount.toString(),
            withdrawal.currency,
            'KYC verification required. Please complete identity verification.'
          ).catch(() => {});
        }
        continue;
      }

      // Auto-approve if under limit, else skip (needs admin action)
      const requiresAdmin = totalAmt > AUTO_APPROVE_LIMIT;
      if (requiresAdmin) {
        // Just notify admin, don't process
        console.log(`⏳ Withdrawal ${withdrawal.id} (${totalAmt} ${withdrawal.currency}) requires admin approval`);
        io.to('admin').emit('withdrawal:pending_review', {
          withdrawalId: withdrawal.id,
          amount:       totalAmt,
          currency:     withdrawal.currency,
          userId:       withdrawal.userId,
        });
        continue;
      }

      // Check hot wallet has enough
      if (withdrawal.currency === 'USDT' && remainingHotBalance < amount) {
        console.warn(`⚠️  Hot wallet insufficient: need ${amount} USDT, have ${remainingHotBalance.toFixed(2)}`);
        io.to('admin').emit('alert:hot_wallet_low_usdt', { needed: amount, available: remainingHotBalance });
        break; // Stop processing — fund hot wallet first
      }

      // Broadcast on-chain
      await broadcastWithdrawal(withdrawal);
      remainingHotBalance -= amount;
    }
  } catch (err) {
    console.error('Withdrawal processor error:', err);
  }
}

// ─── Broadcast a single withdrawal to the TRON network ───────────────────────

async function broadcastWithdrawal(withdrawal: any) {
  const withdrawalId = withdrawal.id;

  try {
    console.log(`📤 Broadcasting withdrawal ${withdrawalId}: ${withdrawal.netAmount} ${withdrawal.currency} → ${withdrawal.toAddress}`);

    // Mark as processing immediately to prevent double-broadcast
    await prisma.withdrawal.update({
      where: { id: withdrawalId },
      data:  { status: 'processing', processedAt: new Date() },
    });

    let txHash: string;

    if (withdrawal.currency === 'USDT' && withdrawal.network === 'TRC20') {
      txHash = await broadcastUSDTWithdrawal(
        withdrawal.toAddress,
        withdrawal.netAmount.toString()
      );
    } else if (withdrawal.currency === 'TRX') {
      txHash = await broadcastTRXWithdrawal(
        withdrawal.toAddress,
        withdrawal.netAmount.toString()
      );
    } else {
      throw new Error(`Unsupported currency/network: ${withdrawal.currency}/${withdrawal.network}`);
    }

    // Update to 'broadcast' status with txHash
    await prisma.withdrawal.update({
      where: { id: withdrawalId },
      data:  { status: 'broadcast', txHash },
    });

    console.log(`✅ Broadcast ${withdrawalId}: txHash=${txHash.slice(0, 16)}...`);

    // WebSocket notify
    io.to(`user:${withdrawal.userId}`).emit('withdrawal:broadcast', {
      withdrawalId,
      txHash,
      currency: withdrawal.currency,
      amount:   withdrawal.netAmount.toString(),
    });

    // Email notify
    if (withdrawal.user?.email) {
      sendWithdrawalProcessedEmail(
        withdrawal.user.email,
        withdrawal.amount.toString(),
        withdrawal.currency,
        withdrawal.toAddress,
        txHash
      ).catch(() => {});
    }
  } catch (err: any) {
    console.error(`❌ Broadcast failed for ${withdrawalId}:`, err.message);

    // Roll back to pending for retry OR mark failed after too many attempts
    const retryCount = parseInt(await redis.get(`withdraw:retry:${withdrawalId}`) || '0');

    if (retryCount >= 3) {
      // After 3 failures → mark failed and unfreeze funds
      await prisma.$transaction(async (tx) => {
        await tx.withdrawal.update({
          where: { id: withdrawalId },
          data:  {
            status:          'failed',
            rejectionReason: `Broadcast failed after 3 attempts: ${err.message}`,
          },
        });
        await tx.walletAccount.update({
          where: { id: withdrawal.walletAccountId },
          data:  { frozen: { decrement: parseFloat(withdrawal.amount.toString()) } },
        });
      });

      if (withdrawal.user?.email) {
        sendWithdrawalRejectedEmail(
          withdrawal.user.email,
          withdrawal.amount.toString(),
          withdrawal.currency,
          'Transaction failed. Funds have been returned to your account.'
        ).catch(() => {});
      }

      await redis.del(`withdraw:retry:${withdrawalId}`);
    } else {
      // Retry later
      await prisma.withdrawal.update({
        where: { id: withdrawalId },
        data:  { status: 'pending' }, // back to queue
      });
      await redis.set(`withdraw:retry:${withdrawalId}`, String(retryCount + 1), 'EX', 3600);
    }
  }
}

// ─── Step 2: Monitor broadcast withdrawals for confirmation ───────────────────

async function monitorBroadcastWithdrawals() {
  try {
    const broadcast = await prisma.withdrawal.findMany({
      where:   { status: 'broadcast', txHash: { not: null } },
      include: { user: { select: { email: true } } },
    });
    if (broadcast.length === 0) return;

    const tronWeb = getTronWeb();
    let currentBlock: any;
    try {
      currentBlock = await tronWeb.trx.getCurrentBlock();
    } catch {
      return;
    }
    const currentNum = currentBlock?.block_header?.raw_data?.number ?? 0;

    for (const w of broadcast) {
      try {
        const txInfo = await tronWeb.trx.getTransactionInfo(w.txHash!);
        if (!txInfo || !txInfo.blockNumber) continue;

        const confs = currentNum - txInfo.blockNumber;

        if (confs >= REQUIRED_CONFS) {
          await prisma.withdrawal.update({
            where: { id: w.id },
            data:  { status: 'confirmed', confirmedAt: new Date() },
          });

          console.log(`✅ Withdrawal confirmed: ${w.id} (${w.netAmount} ${w.currency})`);

          // Unfreeze funds (they were sent — reduce balance and frozen)
          const amt = parseFloat(w.amount.toString());
          await prisma.walletAccount.update({
            where: { id: w.walletAccountId },
            data:  {
              balance: { decrement: amt },
              frozen:  { decrement: amt },
            },
          });

          // Ledger entry
          const wallet = await prisma.walletAccount.findUnique({ where: { id: w.walletAccountId } });
          if (wallet) {
            const balBefore = Number(wallet.balance) + amt; // before decrement
            await prisma.ledgerEntry.create({
              data: {
                userId:       w.userId,
                currency:     w.currency,
                type:         'withdrawal',
                amount:       -amt,
                balanceBefore: balBefore,
                balanceAfter:  Number(wallet.balance),
                refType:      'withdrawal',
                refId:        w.id,
                withdrawalId: w.id,
                note:         `Withdrawal confirmed: ${w.txHash}`,
              },
            });
          }

          // WebSocket notify
          io.to(`user:${w.userId}`).emit('withdrawal:confirmed', {
            withdrawalId: w.id,
            txHash:       w.txHash,
            currency:     w.currency,
            amount:       w.netAmount.toString(),
          });
        }
      } catch { /* skip per-tx errors */ }
    }
  } catch (err) {
    console.error('Confirmation monitor error:', err);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// FUNDS SWEEP — consolidate user deposits to hot wallet
// ═══════════════════════════════════════════════════════════════════════════════

const SWEEP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
let sweepRunning = false;

export async function startFundsSweeper() {
  if (sweepRunning) return;
  sweepRunning = true;
  console.log('🧹 Funds sweeper started (every 1 hour)');
  setInterval(sweepUserWallets, SWEEP_INTERVAL_MS);
}

async function sweepUserWallets() {
  if (!MASTER_MNEMONIC) return; // Can't sweep without mnemonic

  try {
    const { address: hotAddress } = await getHotWallet();

    // Find user wallets with significant USDT balance (exclude hot wallet index 0)
    const wallets = await prisma.walletAccount.findMany({
      where: {
        network:  'TRC20',
        currency: 'USDT',
        hdIndex:  { gt: 0 }, // skip hot wallet itself
      },
    });

    for (const wallet of wallets) {
      try {
        const onChainBal = parseFloat(await getOnChainUSDTBalance(wallet.address));
        if (onChainBal < MIN_SWEEP_AMOUNT) continue;

        // Check TRX balance for gas
        const trxBal = await getOnChainTRXBalance(wallet.address);
        if (trxBal < 5) {
          console.log(`⚠️  Wallet ${wallet.address.slice(0, 12)} has ${onChainBal} USDT but only ${trxBal} TRX — needs TRX for gas`);
          continue; // Skip — need to fund with TRX first
        }

        const { privateKey } = await deriveAddress(wallet.hdIndex);
        const tronWeb = new TronWeb({
          fullHost: TRON_FULL_HOST,
          headers:  TRON_HEADERS,
          privateKey,
        });

        // Leave 1 USDT in wallet for gas buffer (TRC20 needs energy/bandwidth)
        const sweepAmount = onChainBal - 1;
        if (sweepAmount <= 0) continue;

        const amountSun  = BigInt(Math.round(sweepAmount * 1_000_000)).toString();
        const contract   = await tronWeb.contract().at(USDT_CONTRACT);
        const txHash     = await contract.transfer(hotAddress, amountSun).send({ feeLimit: 10_000_000 });

        console.log(`🧹 Swept ${sweepAmount.toFixed(2)} USDT from ${wallet.address.slice(0, 12)} → hot wallet [${txHash.slice(0, 16)}...]`);
      } catch (err: any) {
        // Per-wallet sweep errors are non-fatal
        console.warn(`Sweep failed for ${wallet.address.slice(0, 12)}:`, err.message);
      }
    }
  } catch (err) {
    console.error('Funds sweeper error:', err);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// BROADCAST FUNCTIONS (also used by admin controller)
// ═══════════════════════════════════════════════════════════════════════════════

export async function broadcastUSDTWithdrawal(
  toAddress: string,
  amount: string
): Promise<string> {
  const { privateKey } = await getHotWallet();
  return broadcastUSDTTransfer(privateKey, toAddress, amount);
}

export async function broadcastTRXWithdrawal(
  toAddress: string,
  amount: string
): Promise<string> {
  const { privateKey } = await getHotWallet();
  return broadcastTRXTransfer(privateKey, toAddress, amount);
}

export async function broadcastUSDTTransfer(
  privateKey: string,
  toAddress: string,
  amount: string
): Promise<string> {
  const tronWeb = getSignedTronWeb(privateKey);
  const amountSun = BigInt(Math.round(parseFloat(amount) * 1_000_000)).toString();
  const contract = await tronWeb.contract().at(USDT_CONTRACT);
  const txResult = await contract.transfer(toAddress, amountSun).send({
    feeLimit: 10_000_000,
    callValue: 0,
  });
  return txResult as string;
}

export async function broadcastTRXTransfer(
  privateKey: string,
  toAddress: string,
  amount: string
): Promise<string> {
  const tronWeb = getSignedTronWeb(privateKey);
  const amountSun = Math.round(parseFloat(amount) * 1_000_000);
  const tx = await tronWeb.trx.sendTransaction(toAddress, amountSun);
  return tx.txid as string;
}
