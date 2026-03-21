import { Router } from 'express';
import {
  register,
  verifyEmail,
  resendVerificationEmail,
  verifyRegistrationPhoneOtp,
  resendRegistrationPhoneOtp,
  login,
  getMe,
  refreshToken,
  logout,
  setup2FA,
  enable2FA,
  disable2FA,
  changePassword,
  forgotPassword,
  resetPassword,
  devGetOtp,
  setAntiPhishing,
  getLoginHistory,
  getSessions,
  revokeSession,
} from '../controllers/auth.controller';
import { authenticate } from '../middleware/auth';
import {
  sendOtp, sendOtpValidation,
  verifyOtp, verifyOtpValidation,
  getPhoneStatus,
  sendWithdrawalOtp,
  sendSensitiveActionOtp,
} from '../controllers/otp.controller';
import { forgotPasswordLimiter, sensitiveLimiter } from '../middleware/rateLimit';
import { requireCaptcha } from '../middleware/captcha';

const router = Router();

router.post('/register', requireCaptcha('register'), register);
router.post('/verify-email', verifyEmail);
router.post('/resend-verification', requireCaptcha('resend_verification'), resendVerificationEmail);
router.post('/phone/register/verify-otp', verifyRegistrationPhoneOtp);
router.post('/phone/register/resend-otp', resendRegistrationPhoneOtp);
router.post('/login', requireCaptcha('login'), login);
router.get('/me', authenticate, getMe);
router.post('/refresh', refreshToken);
router.post('/logout', authenticate, logout);
router.post('/change-password', authenticate, sensitiveLimiter, changePassword);
router.post('/forgot-password', requireCaptcha('forgot_password'), forgotPasswordLimiter, forgotPassword);
router.post('/reset-password', requireCaptcha('reset_password'), resetPassword);

// 2FA
router.post('/2fa/setup',    authenticate, setup2FA);
router.post('/2fa/enable',   authenticate, enable2FA);
router.post('/2fa/disable',  authenticate, sensitiveLimiter, disable2FA);

// Anti-phishing code
router.post('/anti-phishing', authenticate, sensitiveLimiter, setAntiPhishing);

// Login history & session management
router.get('/login-history',       authenticate, getLoginHistory);
router.get('/sessions',            authenticate, getSessions);
router.delete('/sessions/:sessionId', authenticate, revokeSession);

// ─── Dev OTP (non-production only) ────────────────────────────────────────────
router.get('/dev-otp/:email', devGetOtp);

// ─── Phone OTP ────────────────────────────────────────────────────────────────
router.get('/phone/status',         authenticate, getPhoneStatus);
router.post('/phone/send-otp',      authenticate, sensitiveLimiter, sendOtpValidation,    sendOtp);
router.post('/phone/verify-otp',    authenticate, sensitiveLimiter, verifyOtpValidation,  verifyOtp);
router.post('/withdrawal-otp/send', authenticate, sensitiveLimiter, sendWithdrawalOtp);
router.post('/sensitive/send-otp',  authenticate, sensitiveLimiter, sendSensitiveActionOtp);

export default router;
