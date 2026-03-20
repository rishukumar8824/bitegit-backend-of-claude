import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireAdmin, requireSuperAdmin } from '../middleware/admin';
import { adminLimiter, adminWriteLimiter } from '../middleware/rateLimit';
import {
  getStats,
  listUsers,
  getUserDetail,
  updateUserStatus,
  updateUserStatusValidation,
  setUserRole,
  setUserRoleValidation,
  listPendingKyc,
  reviewKyc,
  reviewKycValidation,
  listPendingWithdrawals,
  processWithdrawal,
  processWithdrawalValidation,
  adjustBalance,
  adjustBalanceValidation,
} from '../controllers/admin.controller';

import {
  adminListNetworks,
  adminUpdateNetwork,
  updateNetworkValidation,
  adminListDeposits,
  adminListWithdrawals,
  adminApproveWithdrawal,
  approveWithdrawalValidation,
  adminRejectWithdrawal,
  rejectWithdrawalValidation,
  adminGetHotWalletBalances,
  adminWalletStats,
  adminGetUserWallet,
  adminGenerateHotWallet,
} from '../controllers/admin.wallet.controller';
import {
  adminGetSupportConversation,
  adminListSupportConversations,
  adminSendSupportMessage,
  adminUpdateSupportStatus,
  sendSupportMessageValidation,
  updateSupportStatusValidation,
} from '../controllers/support.controller';
import {
  getAuditLogDetail,
  listAuditLogs,
} from '../controllers/admin.audit.controller';
import {
  adminAllowAdminIp,
  adminBlockCountry,
  adminBlockIp,
  adminGetRiskConfig,
  adminListAdminAllowedIps,
  adminListBlockedCountries,
  adminListBlockedIps,
  adminListSuspiciousActivity,
  adminRemoveAdminIp,
  adminUnblockCountry,
  adminUnblockIp,
  adminUpdateRiskConfig,
  allowAdminIpValidation,
  blockCountryValidation,
  blockIpValidation,
  removeAdminIpValidation,
  unblockCountryValidation,
  unblockIpValidation,
  updateRiskConfigValidation,
} from '../controllers/admin.risk.controller';
import {
  adminCreateComplianceFlag,
  adminExportComplianceTransactionsCsv,
  adminListComplianceFlags,
  adminUpdateComplianceFlag,
  createComplianceFlagValidation,
  updateComplianceFlagValidation,
} from '../controllers/admin.compliance.controller';
import {
  adminMonitoringApiLogs,
  adminMonitoringOverview,
} from '../controllers/admin.monitoring.controller';

const router = Router();

// All admin routes require auth + admin role
router.use(authenticate, adminLimiter, requireAdmin);
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  return adminWriteLimiter(req, res, next);
});

// ─── Dashboard ────────────────────────────────────────────────────────────────
router.get('/stats', getStats);
router.get('/audit-logs', listAuditLogs);
router.get('/audit-logs/:id', getAuditLogDetail);

// ─── Users ────────────────────────────────────────────────────────────────────
router.get('/users', listUsers);
router.get('/users/:id', getUserDetail);
router.patch('/users/:id/status', updateUserStatusValidation, updateUserStatus);
router.patch('/users/:id/role', setUserRoleValidation, setUserRole);
router.post('/users/:id/balance', adjustBalanceValidation, adjustBalance);

// ─── KYC ──────────────────────────────────────────────────────────────────────
router.get('/kyc', listPendingKyc);
router.post('/kyc/:id/review', reviewKycValidation, reviewKyc);

// ─── Legacy Withdrawals (admin.controller) ────────────────────────────────────
router.get('/withdrawals', listPendingWithdrawals);
router.post('/withdrawals/:id/process', processWithdrawalValidation, processWithdrawal);

// ─── Multi-Chain Wallet Management ────────────────────────────────────────────

// Network config
router.get('/wallet/networks',              adminListNetworks);
router.patch('/wallet/networks/:network',   updateNetworkValidation, adminUpdateNetwork);

// Deposits — all networks
router.get('/wallet/deposits',              adminListDeposits);

// Withdrawals — all networks (multi-chain)
router.get('/wallet/withdrawals',           adminListWithdrawals);
router.post('/wallet/withdrawals/:id/approve', approveWithdrawalValidation, adminApproveWithdrawal);
router.post('/wallet/withdrawals/:id/reject',  rejectWithdrawalValidation,  adminRejectWithdrawal);

// Hot wallet balances
router.get('/wallet/hot-wallet',            adminGetHotWalletBalances);

// Generate / reveal EVM hot wallet addresses (one-time setup helper)
router.get('/wallet/generate-hot-wallet',   adminGenerateHotWallet);

// Wallet dashboard stats
router.get('/wallet/stats',                 adminWalletStats);

// Per-user wallet view
router.get('/wallet/users/:userId',         adminGetUserWallet);

// Support chat
router.get('/support/conversations',            adminListSupportConversations);
router.get('/support/conversations/:id',        adminGetSupportConversation);
router.post('/support/conversations/:id/messages', sendSupportMessageValidation, adminSendSupportMessage);
router.patch('/support/conversations/:id/status', updateSupportStatusValidation, adminUpdateSupportStatus);

// Risk management
router.get('/risk/config', adminGetRiskConfig);
router.put('/risk/config', updateRiskConfigValidation, adminUpdateRiskConfig);
router.get('/risk/blocked-ips', adminListBlockedIps);
router.get('/risk/blocked-countries', adminListBlockedCountries);
router.get('/risk/admin-allowed-ips', adminListAdminAllowedIps);
router.post('/risk/block-ip', blockIpValidation, adminBlockIp);
router.post('/risk/block-country', blockCountryValidation, adminBlockCountry);
router.post('/risk/admin-allowed-ips', requireSuperAdmin, allowAdminIpValidation, adminAllowAdminIp);
router.delete('/risk/block-ip/:id', unblockIpValidation, adminUnblockIp);
router.delete('/risk/block-country/:id', unblockCountryValidation, adminUnblockCountry);
router.delete('/risk/admin-allowed-ips/:id', requireSuperAdmin, removeAdminIpValidation, adminRemoveAdminIp);
router.get('/risk/suspicious', adminListSuspiciousActivity);

// Compliance
router.get('/compliance/flags', adminListComplianceFlags);
router.post('/compliance/flags', createComplianceFlagValidation, adminCreateComplianceFlag);
router.patch('/compliance/flags/:id', updateComplianceFlagValidation, adminUpdateComplianceFlag);
router.get('/compliance/export/transactions.csv', adminExportComplianceTransactionsCsv);

// Monitoring
router.get('/monitoring/overview', adminMonitoringOverview);
router.get('/monitoring/api-logs', adminMonitoringApiLogs);

export default router;
