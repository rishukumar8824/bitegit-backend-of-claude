import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { sensitiveLimiter } from '../middleware/rateLimit';
import {
  getNetworks,
  getBalances,
  getDepositAddress, getDepositAddressValidation,
  getDeposits,
  getWithdrawals,
  withdraw, withdrawValidation,
  getFeeEstimate,
  listWhitelist,
  addToWhitelist, addWhitelistValidation,
  removeFromWhitelist,
  getLedger,
  transfer, transferValidation,
} from '../controllers/wallet.controller';

const router = Router();

// ─── Public routes ────────────────────────────────────────────────────────────

// Supported networks + fee info (public — shown on deposit/withdraw pages)
router.get('/networks',     getNetworks);
router.get('/fee-estimate', getFeeEstimate);

// ─── Authenticated routes ─────────────────────────────────────────────────────

router.use(authenticate);

// Balances
router.get('/balances', getBalances);

// Deposit
router.get('/deposit-address', getDepositAddressValidation, getDepositAddress);
router.get('/deposits',        getDeposits);

// Withdrawal
router.get('/withdrawals',                              getWithdrawals);
router.post('/withdraw', sensitiveLimiter, withdrawValidation, withdraw);

// Whitelist
router.get('/whitelist',        listWhitelist);
router.post('/whitelist',       sensitiveLimiter, addWhitelistValidation, addToWhitelist);
router.delete('/whitelist/:id', sensitiveLimiter, removeFromWhitelist);

// Ledger
router.get('/ledger', getLedger);

// Internal transfer
router.post('/transfer', sensitiveLimiter, transferValidation, transfer);

export default router;
