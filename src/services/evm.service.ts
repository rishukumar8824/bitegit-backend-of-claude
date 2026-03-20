/**
 * EVM Chain Service (ERC20 / BEP20)
 * ──────────────────────────────────
 * Handles Ethereum (ERC20) and Binance Smart Chain (BEP20) for:
 *  - HD wallet address derivation (BIP44: m/44'/60'/0'/0/{index})
 *  - Deposit detection via getLogs (Transfer events)
 *  - Confirmation tracking + balance crediting
 *  - Auto-withdrawal broadcasting with retry
 *  - Confirmation monitoring post-broadcast
 *  - Hot wallet sweep from user deposit addresses
 */

import { ethers } from 'ethers';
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
import {
  notifyDepositDetected,
  notifyDepositCredited,
  notifyWithdrawalApproved,
  notifyWithdrawalRejected,
} from './notification.service';

// ─── ERC20 ABI (minimal — transfer + balanceOf + Transfer event) ────────────

const ERC20_ABI = [
  'function transfer(address to, uint256 value) returns (bool)',
  'function balanceOf(address owner) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

// ─── Per-network config ───────────────────────────────────────────────────────

interface EvmNetworkConfig {
  rpcUrl: string;
  usdtContract: string;
  usdtDecimals: number;
  chainId: number;
  requiredConfs: number;
  gasLimit: bigint;
  minDepositAmount: number;
  minSweepAmount: number;
  nativeCoinSymbol: string;
  blockScanChunkSize: number; // max blocks per getLogs call
}

const DEFAULT_EVM_NETWORKS: Record<string, EvmNetworkConfig> = {
  ERC20: {
    rpcUrl:            process.env.ETH_RPC_URL || '',
    usdtContract:      process.env.USDT_ERC20_CONTRACT || '0xdAC17F958D2ee523a2206206994597C13D831ec7',
    usdtDecimals:      6,
    chainId:           1,
    requiredConfs:     12,
    gasLimit:          BigInt(100_000),
    minDepositAmount:  1,
    minSweepAmount:    20,
    nativeCoinSymbol:  'ETH',
    blockScanChunkSize: 500,
  },
  BEP20: {
    rpcUrl:            process.env.BSC_RPC_URL || '',
    usdtContract:      process.env.USDT_BEP20_CONTRACT || '0x55d398326f99059fF775485246999027B3197955',
    usdtDecimals:      18,
    chainId:           56,
    requiredConfs:     15,
    gasLimit:          BigInt(100_000),
    minDepositAmount:  1,
    minSweepAmount:    5,
    nativeCoinSymbol:  'BNB',
    blockScanChunkSize: 2000,
  },
};

// ─── Provider pool (lazy) ─────────────────────────────────────────────────────

const providers: Record<string, ethers.JsonRpcProvider> = {};

function getProvider(network: string): ethers.JsonRpcProvider {
  if (!providers[network]) {
    const cfg = DEFAULT_EVM_NETWORKS[network];
    if (!cfg?.rpcUrl) throw new Error(`RPC URL not configured for ${network}. Set ETH_RPC_URL / BSC_RPC_URL.`);
    providers[network] = new ethers.JsonRpcProvider(cfg.rpcUrl);
  }
  return providers[network];
}

function getConfig(network: string): EvmNetworkConfig {
  const cfg = DEFAULT_EVM_NETWORKS[network];
  if (!cfg) throw new Error(`Unknown EVM network: ${network}`);
  return cfg;
}

// ─── HD Wallet Derivation (BIP44 — same path for ETH + BSC) ──────────────────
// Path: m/44'/60'/0'/0/{index}

async function deriveEvmKey(index: number): Promise<{ address: string; privateKey: string }> {
  const mnemonic = process.env.HD_MNEMONIC;
  if (!mnemonic) throw new Error('HD_MNEMONIC not configured');

  const seed  = await bip39.mnemonicToSeed(mnemonic);
  const root  = HDKey.fromMasterSeed(seed);
  const child = root.derive(`m/44'/60'/0'/0/${index}`);
  if (!child.privateKey) throw new Error('EVM key derivation failed');

  const privHex = child.privateKey.toString('hex');
  const wallet  = new ethers.Wallet('0x' + privHex);
  return { address: wallet.address, privateKey: wallet.privateKey };
}

// ─── Get or create EVM wallet for user ───────────────────────────────────────

export async function getOrCreateEvmWallet(
  userId: string,
  currency: string = 'USDT',
  network: string
) {
  const existing = await prisma.walletAccount.findUnique({
    where: { userId_currency_network: { userId, currency, network } },
  });
  if (existing) return existing;

  // Globally unique HD index per network (ETH and BSC share coin type 60 but
  // we namespace by network in DB so each user gets a separate address per chain)
  const count = await prisma.walletAccount.count({ where: { network } });
  const { address } = await deriveEvmKey(count);

  return prisma.walletAccount.create({
    data: { userId, currency, network, address, hdIndex: count },
  });
}

// ─── Scan chain for new deposits ──────────────────────────────────────────────

async function scanEvmDeposits(network: string) {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return;

  try {
    const provider      = getProvider(network);
    const latestBlock   = await provider.getBlockNumber();
    const redisKey      = `evm:${network}:lastBlock`;
    const lastRaw       = await redis.get(redisKey);
    const fromBlock     = lastRaw ? parseInt(lastRaw) + 1 : Math.max(0, latestBlock - 20);

    if (fromBlock > latestBlock) return;

    // Load all deposit addresses for this network
    const wallets = await prisma.walletAccount.findMany({
      where:  { network },
      select: { id: true, userId: true, address: true },
    });
    if (wallets.length === 0) {
      await redis.set(redisKey, latestBlock.toString());
      return;
    }

    const addressMap = new Map(wallets.map(w => [w.address.toLowerCase(), w]));

    const transferTopic = ethers.id('Transfer(address,address,uint256)');
    const toTopics = wallets.map(w =>
      ethers.zeroPadValue(w.address.toLowerCase(), 32)
    );

    // Scan in chunks to respect RPC limits
    for (let from = fromBlock; from <= latestBlock; from += cfg.blockScanChunkSize) {
      const to = Math.min(from + cfg.blockScanChunkSize - 1, latestBlock);

      const logs = await provider.getLogs({
        address:   cfg.usdtContract,
        topics:    [transferTopic, null, toTopics],
        fromBlock: from,
        toBlock:   to,
      });

      for (const log of logs) {
        const toAddr   = ('0x' + log.topics[2].slice(26)).toLowerCase();
        const wallet   = addressMap.get(toAddr);
        if (!wallet) continue;

        const iface      = new ethers.Interface(ERC20_ABI);
        const parsedLog  = iface.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsedLog) continue;

        const rawAmount  = parsedLog.args[2] as bigint;
        const amount     = parseFloat(ethers.formatUnits(rawAmount, cfg.usdtDecimals));
        if (amount < cfg.minDepositAmount) continue;

        const txHash = log.transactionHash;
        const exists = await prisma.deposit.findFirst({ where: { txHash } });
        if (exists) continue;

        const fromAddr = ('0x' + log.topics[1].slice(26)).toLowerCase();
        const confs    = latestBlock - log.blockNumber;

        await prisma.deposit.create({
          data: {
            userId:          wallet.userId,
            walletAccountId: wallet.id,
            currency:        'USDT',
            network,
            txHash,
            fromAddress:     fromAddr,
            toAddress:       wallet.address,
            amount:          amount.toString(),
            confirmations:   confs,
            requiredConfs:   cfg.requiredConfs,
            status:          'pending',
            blockNumber:     log.blockNumber,
          },
        });

        // Email + WS notification
        const user = await prisma.user.findUnique({
          where: { id: wallet.userId }, select: { email: true },
        });
        if (user?.email) {
          await sendDepositDetectedEmail(user.email, amount.toString(), 'USDT', txHash).catch(() => {});
          await notifyDepositDetected(wallet.userId, amount.toString(), 'USDT', txHash).catch(() => {});
        }
        io.to(`user:${wallet.userId}`).emit('wallet:deposit_detected', {
          currency: 'USDT', network, amount: amount.toString(), txHash,
        });

        console.log(`📥 [${network}] Deposit detected: ${amount} USDT tx:${txHash.slice(0, 12)}...`);
      }
    }

    await redis.set(redisKey, latestBlock.toString());
  } catch (err) {
    console.error(`[${network}] scanEvmDeposits error:`, err);
  }
}

// ─── Update pending deposit confirmations ────────────────────────────────────

async function updateEvmPendingDeposits(network: string) {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return;

  try {
    const provider    = getProvider(network);
    const latestBlock = await provider.getBlockNumber();

    const pending = await prisma.deposit.findMany({
      where: { network, status: { in: ['pending', 'confirming'] } },
    });

    for (const deposit of pending) {
      if (!deposit.blockNumber) continue;
      const confs = latestBlock - deposit.blockNumber;

      if (confs >= cfg.requiredConfs) {
        // Credit user balance (idempotent via transaction)
        await prisma.$transaction(async (tx) => {
          const wallet = await tx.walletAccount.findUnique({
            where: { id: deposit.walletAccountId },
          });
          if (!wallet) return;

          const before = Number(wallet.balance);
          const amt    = Number(deposit.amount);

          await tx.walletAccount.update({
            where: { id: wallet.id },
            data:  { balance: { increment: amt } },
          });
          await tx.deposit.update({
            where: { id: deposit.id },
            data:  { status: 'credited', confirmations: confs, creditedAt: new Date() },
          });
          await tx.ledgerEntry.create({
            data: {
              userId:        deposit.userId,
              currency:      deposit.currency,
              type:          'deposit',
              amount:        amt,
              balanceBefore: before,
              balanceAfter:  before + amt,
              refType:       'deposit',
              refId:         deposit.id,
              depositId:     deposit.id,
              note:          `${network} deposit ${deposit.txHash.slice(0, 12)}...`,
            },
          });
        });

        const user = await prisma.user.findUnique({
          where: { id: deposit.userId }, select: { email: true },
        });
        if (user?.email) {
          await sendDepositCreditedEmail(user.email, deposit.amount.toString(), 'USDT', '0').catch(() => {});
          await notifyDepositCredited(deposit.userId, deposit.amount.toString(), 'USDT').catch(() => {});
        }
        io.to(`user:${deposit.userId}`).emit('wallet:deposit_credited', {
          currency: 'USDT', network, amount: deposit.amount.toString(), txHash: deposit.txHash,
        });

        console.log(`✅ [${network}] Deposit credited: ${deposit.amount} USDT tx:${deposit.txHash.slice(0, 12)}...`);
      } else {
        await prisma.deposit.update({
          where: { id: deposit.id },
          data:  { confirmations: confs, status: 'confirming' },
        });
      }
    }
  } catch (err) {
    console.error(`[${network}] updateEvmPendingDeposits error:`, err);
  }
}

// ─── Derive or load hot wallet private key for a given EVM network ───────────
// Priority: BSC_HOT_WALLET_KEY (BEP20) / ETH_HOT_WALLET_KEY (ERC20) → HD_MNEMONIC index 0

async function getEvmHotWalletKey(network: string): Promise<string> {
  // Network-specific env key first
  if (network === 'BEP20' && process.env.BSC_HOT_WALLET_KEY) {
    return process.env.BSC_HOT_WALLET_KEY;
  }
  if (network === 'ERC20' && process.env.ETH_HOT_WALLET_KEY) {
    return process.env.ETH_HOT_WALLET_KEY;
  }
  // Fallback: legacy HOT_WALLET_PRIVATE_KEY
  if (process.env.HOT_WALLET_PRIVATE_KEY) {
    return process.env.HOT_WALLET_PRIVATE_KEY;
  }
  // Last resort: derive from HD mnemonic at index 0
  const mnemonic = process.env.HD_MNEMONIC;
  if (!mnemonic) throw new Error(`No hot wallet key configured for ${network}. Set BSC_HOT_WALLET_KEY or HD_MNEMONIC.`);
  const { privateKey } = await deriveEvmKey(0);
  return privateKey;
}

// ─── Get EVM hot wallet address (used for sweep target + admin info) ──────────

export async function getEvmHotWalletAddress(network: string): Promise<string> {
  // Prefer explicit env address vars
  if (network === 'BEP20' && process.env.BSC_HOT_WALLET_ADDRESS) {
    return process.env.BSC_HOT_WALLET_ADDRESS;
  }
  if (network === 'ERC20' && process.env.ETH_HOT_WALLET_ADDRESS) {
    return process.env.ETH_HOT_WALLET_ADDRESS;
  }
  if (process.env.EVM_HOT_WALLET_ADDRESS) return process.env.EVM_HOT_WALLET_ADDRESS;
  if (process.env.HOT_WALLET_ADDRESS)     return process.env.HOT_WALLET_ADDRESS;
  // Derive from mnemonic index 0
  const { address } = await deriveEvmKey(0);
  return address;
}

// ─── Broadcast a single EVM withdrawal ───────────────────────────────────────

async function broadcastEvmWithdrawal(withdrawalId: string, network: string): Promise<void> {
  const cfg        = getConfig(network);
  const hotPrivKey = await getEvmHotWalletKey(network).catch((e) => { throw e; });
  if (!hotPrivKey) throw new Error(`Hot wallet key not configured for ${network}`);

  const withdrawal = await prisma.withdrawal.findUnique({ where: { id: withdrawalId } });
  if (!withdrawal) throw new Error('Withdrawal not found');

  const provider  = getProvider(network);
  const hotWallet = new ethers.Wallet(hotPrivKey, provider);
  const contract  = new ethers.Contract(cfg.usdtContract, ERC20_ABI, hotWallet);
  const rawAmount = ethers.parseUnits(withdrawal.netAmount.toString(), cfg.usdtDecimals);

  try {
    await prisma.withdrawal.update({
      where: { id: withdrawalId },
      data:  { status: 'processing', processedAt: new Date() },
    });

    const feeData = await provider.getFeeData();
    const tx = await (contract.transfer as any)(withdrawal.toAddress, rawAmount, {
      gasLimit:            cfg.gasLimit,
      maxFeePerGas:        feeData.maxFeePerGas,
      maxPriorityFeePerGas: feeData.maxPriorityFeePerGas,
    });

    await prisma.withdrawal.update({
      where: { id: withdrawalId },
      data:  { status: 'broadcast', txHash: tx.hash },
    });

    console.log(`📤 [${network}] Withdrawal broadcast: ${withdrawal.amount} USDT to ${withdrawal.toAddress} tx:${tx.hash.slice(0, 12)}...`);
  } catch (err: any) {
    const currentRetry = withdrawal.retryCount ?? 0;
    const newRetry     = currentRetry + 1;

    console.error(`[${network}] broadcastEvmWithdrawal attempt ${newRetry}/3 failed:`, err?.message);

    if (newRetry >= 3) {
      // Return frozen funds to user
      await prisma.$transaction(async (tx) => {
        await tx.walletAccount.update({
          where: { id: withdrawal.walletAccountId },
          data:  { frozen: { decrement: Number(withdrawal.amount) } },
        });
        await tx.withdrawal.update({
          where: { id: withdrawalId },
          data:  {
            status:     'failed',
            retryCount: newRetry,
            lastError:  (err?.message ?? '').slice(0, 200),
          },
        });
      });

      const user = await prisma.user.findUnique({
        where: { id: withdrawal.userId }, select: { email: true },
      });
      if (user?.email) {
        await sendWithdrawalRejectedEmail(
          user.email, withdrawal.amount.toString(), network, 'Broadcast failed after 3 attempts'
        ).catch(() => {});
        await notifyWithdrawalRejected(
          withdrawal.userId, withdrawal.amount.toString(), network, 'Broadcast failed after 3 attempts'
        ).catch(() => {});
      }
    } else {
      // Reset to approved so it retries next cycle
      await prisma.withdrawal.update({
        where: { id: withdrawalId },
        data:  {
          status:     'approved',
          retryCount: newRetry,
          lastError:  (err?.message ?? '').slice(0, 200),
        },
      });
    }
  }
}

// ─── Process pending EVM withdrawals ─────────────────────────────────────────

async function processEvmWithdrawals(network: string) {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return;

  try {
    const autoLimit = parseFloat(process.env.AUTO_APPROVE_LIMIT || '500');

    // Auto-approve small withdrawals
    const pending = await prisma.withdrawal.findMany({
      where: { network, status: 'pending' },
      orderBy: { requestedAt: 'asc' },
      take: 20,
    });
    for (const w of pending) {
      if (Number(w.amount) <= autoLimit) {
        await prisma.withdrawal.update({
          where: { id: w.id },
          data:  { status: 'approved' },
        });
      }
    }

    // Broadcast approved
    const approved = await prisma.withdrawal.findMany({
      where: { network, status: 'approved' },
      orderBy: { requestedAt: 'asc' },
      take: 3, // batch max 3 per cycle to not flood nonce
    });
    for (const w of approved) {
      await broadcastEvmWithdrawal(w.id, network);
    }
  } catch (err) {
    console.error(`[${network}] processEvmWithdrawals error:`, err);
  }
}

// ─── Monitor broadcast withdrawal confirmations ───────────────────────────────

async function monitorEvmWithdrawalConfirmations(network: string) {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return;

  try {
    const provider    = getProvider(network);
    const latestBlock = await provider.getBlockNumber();

    const broadcasts = await prisma.withdrawal.findMany({
      where: { network, status: 'broadcast', txHash: { not: null } },
    });

    for (const w of broadcasts) {
      if (!w.txHash) continue;
      try {
        const receipt = await provider.getTransactionReceipt(w.txHash);
        if (!receipt?.blockNumber) continue;

        const confs = latestBlock - receipt.blockNumber;
        if (confs < cfg.requiredConfs) continue;

        // Confirmed — debit balance + clear frozen
        await prisma.$transaction(async (tx) => {
          const wallet = await tx.walletAccount.findUnique({
            where: { id: w.walletAccountId },
          });
          if (!wallet) return;

          const before = Number(wallet.balance);
          const amt    = Number(w.amount);
          const frozen = Math.min(Number(wallet.frozen), amt);

          await tx.walletAccount.update({
            where: { id: wallet.id },
            data:  { balance: { decrement: amt }, frozen: { decrement: frozen } },
          });
          await tx.withdrawal.update({
            where: { id: w.id },
            data:  { status: 'confirmed', confirmedAt: new Date() },
          });
          await tx.ledgerEntry.create({
            data: {
              userId:        w.userId,
              currency:      w.currency,
              type:          'withdrawal',
              amount:        -amt,
              balanceBefore: before,
              balanceAfter:  before - amt,
              refType:       'withdrawal',
              refId:         w.id,
              withdrawalId:  w.id,
              note:          `${network} withdrawal to ${w.toAddress.slice(0, 10)}...`,
            },
          });
        });

        const user = await prisma.user.findUnique({
          where: { id: w.userId }, select: { email: true },
        });
        if (user?.email) {
          await sendWithdrawalProcessedEmail(user.email, w.amount.toString(), network, w.txHash!).catch(() => {});
          await notifyWithdrawalApproved(w.userId, w.amount.toString(), network, w.txHash!).catch(() => {});
        }
        io.to(`user:${w.userId}`).emit('wallet:withdrawal_confirmed', {
          currency: w.currency, network, amount: w.amount.toString(), txHash: w.txHash,
        });

        console.log(`✅ [${network}] Withdrawal confirmed: ${w.amount} USDT tx:${w.txHash!.slice(0, 12)}...`);
      } catch (txErr) {
        console.error(`[${network}] confirmMonitor error for tx ${w.txHash}:`, txErr);
      }
    }
  } catch (err) {
    console.error(`[${network}] monitorEvmWithdrawalConfirmations error:`, err);
  }
}

// ─── Sweep user wallets to hot wallet ────────────────────────────────────────

async function sweepEvmWallets(network: string) {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return;

  let hotWalletAddress: string;
  let hotPrivKey: string;
  try {
    hotWalletAddress = await getEvmHotWalletAddress(network);
    hotPrivKey       = await getEvmHotWalletKey(network);
  } catch (e) {
    console.warn(`[${network}] sweepEvmWallets: hot wallet not configured, skipping sweep`);
    return;
  }

  try {
    const provider  = getProvider(network);
    const contract  = new ethers.Contract(cfg.usdtContract, ERC20_ABI, provider);
    const wallets   = await prisma.walletAccount.findMany({
      where: { network, currency: 'USDT' },
    });

    for (const wallet of wallets) {
      try {
        const rawBalance = await (contract.balanceOf as any)(wallet.address) as bigint;
        const balance    = parseFloat(ethers.formatUnits(rawBalance, cfg.usdtDecimals));
        if (balance < cfg.minSweepAmount) continue;

        // Derive user private key for this wallet
        const { privateKey } = await deriveEvmKey(wallet.hdIndex);
        const userSigner     = new ethers.Wallet(privateKey, provider);

        // Check native coin for gas
        const nativeBalance = await provider.getBalance(wallet.address);
        const feeData       = await provider.getFeeData();
        const gasPrice      = feeData.maxFeePerGas ?? feeData.gasPrice ?? BigInt(0);
        const estimatedGas  = cfg.gasLimit * gasPrice;

        if (nativeBalance < estimatedGas) {
          console.log(`[${network}] Funding gas for ${wallet.address} (sweep)`);
          const hotW    = new ethers.Wallet(hotPrivKey, provider);
          const fundTx  = await hotW.sendTransaction({
            to:       wallet.address,
            value:    estimatedGas * BigInt(2),
            gasLimit: BigInt(21_000),
          });
          await fundTx.wait(1);
          await new Promise(r => setTimeout(r, 3_000));
        }

        const userContract = new ethers.Contract(cfg.usdtContract, ERC20_ABI, userSigner);
        const sweepTx = await (userContract.transfer as any)(hotWalletAddress, rawBalance, {
          gasLimit: cfg.gasLimit,
        });
        await sweepTx.wait(1);

        console.log(`🧹 [${network}] Swept ${balance.toFixed(4)} USDT from ${wallet.address}`);
      } catch (sweepErr) {
        console.error(`[${network}] Sweep error for ${wallet.address}:`, sweepErr);
      }
    }
  } catch (err) {
    console.error(`[${network}] sweepEvmWallets error:`, err);
  }
}

// ─── Hot wallet on-chain USDT balance ────────────────────────────────────────

export async function getEvmHotWalletBalance(network: string): Promise<number> {
  const cfg = getConfig(network);
  if (!cfg.rpcUrl) return 0;
  try {
    const hotWalletAddress = await getEvmHotWalletAddress(network);
    const provider = getProvider(network);
    const contract = new ethers.Contract(cfg.usdtContract, ERC20_ABI, provider);
    const raw      = await (contract.balanceOf as any)(hotWalletAddress) as bigint;
    return parseFloat(ethers.formatUnits(raw, cfg.usdtDecimals));
  } catch {
    return 0;
  }
}

// ─── Generate / reveal hot wallet info (admin utility) ───────────────────────
// Derives address from HD mnemonic index 0 so admin knows where to send BNB/ETH for gas.

export async function generateEvmHotWallet(network: string): Promise<{
  network: string;
  address: string;
  note: string;
}> {
  const mnemonic = process.env.HD_MNEMONIC;
  if (!mnemonic) throw new Error('HD_MNEMONIC not configured');

  const { address, privateKey } = await deriveEvmKey(0);

  // Surface env-key overrides if already set
  const envKey = network === 'BEP20'
    ? (process.env.BSC_HOT_WALLET_KEY || '')
    : (process.env.ETH_HOT_WALLET_KEY || '');

  const effectiveAddress = envKey
    ? new ethers.Wallet(envKey).address
    : address;

  return {
    network,
    address: effectiveAddress,
    note: envKey
      ? `Using ${network === 'BEP20' ? 'BSC_HOT_WALLET_KEY' : 'ETH_HOT_WALLET_KEY'} from .env`
      : `Derived from HD_MNEMONIC at m/44'/60'/0'/0/0. Fund this address with ${
          network === 'BEP20' ? 'BNB' : 'ETH'
        } for gas before processing withdrawals.`,
  };
}

// ─── Background worker state ──────────────────────────────────────────────────

const workerRunning: Record<string, boolean> = {};

export function startEvmDepositPoller(network: string) {
  if (workerRunning[`dep:${network}`]) return;
  workerRunning[`dep:${network}`] = true;
  console.log(`🔍 [${network}] Deposit poller started (15s)`);
  setInterval(async () => {
    await scanEvmDeposits(network);
    await updateEvmPendingDeposits(network);
  }, 15_000);
}

export function startEvmWithdrawalProcessor(network: string) {
  if (workerRunning[`wdl:${network}`]) return;
  workerRunning[`wdl:${network}`] = true;
  console.log(`📤 [${network}] Withdrawal processor started (30s)`);
  setInterval(() => processEvmWithdrawals(network), 30_000);
}

export function startEvmWithdrawalConfirmationMonitor(network: string) {
  if (workerRunning[`conf:${network}`]) return;
  workerRunning[`conf:${network}`] = true;
  console.log(`👁️  [${network}] Confirmation monitor started (20s)`);
  setInterval(() => monitorEvmWithdrawalConfirmations(network), 20_000);
}

export function startEvmFundsSweeper(network: string) {
  if (workerRunning[`sweep:${network}`]) return;
  workerRunning[`sweep:${network}`] = true;
  console.log(`🧹 [${network}] Funds sweeper started (1h)`);
  setInterval(() => sweepEvmWallets(network), 3_600_000);
}
