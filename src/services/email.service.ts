import nodemailer from 'nodemailer';
import redis from '../config/redis';

// ─── Transporter ──────────────────────────────────────────────────────────────

function configuredSmtpUser() {
  return process.env.SMTP_USER?.trim() || '';
}

function configuredSmtpPass() {
  return process.env.SMTP_PASS?.trim() || '';
}

export function isSmtpConfigured() {
  const user = configuredSmtpUser();
  const pass = configuredSmtpPass();

  return !!(
    user &&
    pass &&
    !user.includes('your-email') &&
    !pass.includes('your-app-password')
  );
}

function getTransporter() {
  const port = parseInt(process.env.SMTP_PORT || '587', 10);

  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    requireTLS: port === 587,
    auth: {
      user: configuredSmtpUser(),
      pass: configuredSmtpPass(),
    },
  });
}

function fromAddress() {
  const configured = process.env.SMTP_FROM?.trim();
  const smtpUser = configuredSmtpUser();

  if (!configured || configured.includes('noreply@bitegit.com')) {
    return smtpUser ? `BITEGIT <${smtpUser}>` : 'BITEGIT <noreply@bitegit.com>';
  }

  return configured;
}

const FROM = fromAddress();
const APP_URL = process.env.APP_URL || 'http://localhost:3000';

// Store OTP in Redis for dev lookup (30 min TTL), keyed by email + type
async function storeDevOtp(email: string, type: 'verify' | 'reset', otp: string) {
  if (process.env.NODE_ENV !== 'production') {
    await redis.setex(`dev_otp:${type}:${email}`, 1800, otp);
  }
}

async function send(to: string, subject: string, html: string) {
  if (!isSmtpConfigured()) {
    // Dev mode — just log, email not sent
    console.log(`📧 [EMAIL SKIPPED - no SMTP] To: ${to} | Subject: ${subject}`);
    return false;
  }
  try {
    const info = await getTransporter().sendMail({ from: FROM, to, subject, html });
    console.log(`📧 Email sent to ${to}: ${subject} (${info.messageId})`);
    return true;
  } catch (err: any) {
    console.error(`📧 Email failed to ${to}:`, err.message);
    return false;
  }
}

// ─── Templates ────────────────────────────────────────────────────────────────

function layout(title: string, body: string) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — BITEGIT</title>
</head>
<body style="margin:0;padding:0;background-color:#0d0d0d;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d0d0d;padding:40px 20px;">
    <tr><td align="center">
      <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#141414;border-radius:16px;overflow:hidden;border:1px solid #2a2a2a;">
        <!-- Header -->
        <tr>
          <td style="background:linear-gradient(135deg,#1a1a1a 0%,#0d0d0d 100%);border-bottom:3px solid #f0b90b;padding:28px 36px;text-align:center;">
            <table width="100%" cellpadding="0" cellspacing="0">
              <tr>
                <td align="left">
                  <span style="font-size:28px;font-weight:900;color:#f0b90b;letter-spacing:2px;text-decoration:none;">&#9889; BITEGIT</span>
                </td>
                <td align="right">
                  <span style="font-size:12px;color:#666;letter-spacing:1px;text-transform:uppercase;">Crypto Exchange</span>
                </td>
              </tr>
            </table>
          </td>
        </tr>
        <!-- Body -->
        <tr>
          <td style="padding:36px 36px 28px;color:#e0e0e0;">
            ${body}
          </td>
        </tr>
        <!-- Footer -->
        <tr>
          <td style="background:#0d0d0d;padding:20px 36px;border-top:1px solid #2a2a2a;text-align:center;">
            <p style="margin:0 0 6px;font-size:12px;color:#555;">This is an automated message — please do not reply.</p>
            <p style="margin:0;font-size:12px;color:#444;">© ${new Date().getFullYear()} BITEGIT Exchange. All rights reserved.</p>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function otpBlock(otp: string, expiryText: string) {
  return `
    <div style="background:#1a1a1a;border:1px solid #2a2a2a;border-radius:12px;padding:28px;text-align:center;margin:24px 0;">
      <p style="margin:0 0 12px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:1px;">Your verification code</p>
      <div style="background:#0d0d0d;border:2px solid #f0b90b;border-radius:10px;display:inline-block;padding:14px 36px;margin-bottom:14px;">
        <span style="font-size:42px;font-weight:900;color:#f0b90b;letter-spacing:12px;font-family:monospace;">${otp}</span>
      </div>
      <p style="margin:0;font-size:13px;color:#666;">Expires in <strong style="color:#e0e0e0;">${expiryText}</strong></p>
    </div>
  `;
}

// ─── Auth Emails ──────────────────────────────────────────────────────────────

export async function sendVerificationEmail(to: string, otp: string) {
  // Always store for dev lookup regardless of SMTP state
  await storeDevOtp(to, 'verify', otp);

  const html = layout('Email Verification', `
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#e0e0e0;">Verify your email address</h2>
    <p style="margin:0 0 4px;color:#888;font-size:14px;">Welcome to BITEGIT! Use the code below to complete your registration.</p>
    ${otpBlock(otp, '15 minutes')}
    <div style="background:#1a1a1a;border-left:3px solid #f0b90b;border-radius:0 8px 8px 0;padding:12px 16px;margin-top:8px;">
      <p style="margin:0;font-size:13px;color:#888;">&#128274; Never share this code with anyone. BITEGIT staff will never ask for it.</p>
    </div>
    <p style="margin:20px 0 0;font-size:13px;color:#666;">If you didn't create an account, you can safely ignore this email.</p>
  `);
  return send(to, 'Verify your BITEGIT account — action required', html);
}

export async function sendPasswordResetEmail(to: string, otp: string) {
  // Always store for dev lookup regardless of SMTP state
  await storeDevOtp(to, 'reset', otp);

  const html = layout('Password Reset', `
    <h2 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#e0e0e0;">Reset your password</h2>
    <p style="margin:0 0 4px;color:#888;font-size:14px;">We received a password reset request for your BITEGIT account.</p>
    ${otpBlock(otp, '10 minutes')}
    <div style="background:#1a1a1a;border-left:3px solid #f44336;border-radius:0 8px 8px 0;padding:12px 16px;margin-top:8px;">
      <p style="margin:0;font-size:13px;color:#f44336;font-weight:600;">&#9888;&#65039; If you didn't request this, change your password immediately and contact support.</p>
    </div>
    <p style="margin:20px 0 0;font-size:13px;color:#666;">This code can only be used once. If it expires, request a new one.</p>
  `);
  return send(to, 'BITEGIT Password Reset — action required', html);
}

// ─── Deposit Emails ───────────────────────────────────────────────────────────

export async function sendDepositDetectedEmail(to: string, amount: string, currency: string, txHash: string) {
  const html = layout('Deposit Detected', `
    <h2>Deposit Detected</h2>
    <p>We detected an incoming deposit to your account:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Amount</td><td style="padding:8px;color:#f0b90b;font-weight:bold">${amount} ${currency}</td></tr>
      <tr><td style="padding:8px;color:#999">Status</td><td style="padding:8px">Confirming...</td></tr>
      <tr><td style="padding:8px;color:#999">TX Hash</td><td style="padding:8px;font-size:12px;word-break:break-all">${txHash}</td></tr>
    </table>
    <p>Your balance will be updated after confirmation.</p>
  `);
  await send(to, `Deposit of ${amount} ${currency} detected`, html);
}

export async function sendDepositCreditedEmail(to: string, amount: string, currency: string, newBalance: string) {
  const html = layout('Deposit Credited', `
    <h2 style="color:#4caf50">✅ Deposit Credited</h2>
    <p>Your deposit has been confirmed and credited to your account:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Amount Credited</td><td style="padding:8px;color:#4caf50;font-weight:bold">+${amount} ${currency}</td></tr>
      <tr><td style="padding:8px;color:#999">New Balance</td><td style="padding:8px;font-weight:bold">${newBalance} ${currency}</td></tr>
    </table>
  `);
  await send(to, `${amount} ${currency} credited to your account`, html);
}

// ─── Withdrawal Emails ────────────────────────────────────────────────────────

export async function sendWithdrawalRequestedEmail(to: string, amount: string, currency: string, toAddress: string) {
  const html = layout('Withdrawal Requested', `
    <h2>Withdrawal Request Submitted</h2>
    <p>Your withdrawal request is under review:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Amount</td><td style="padding:8px;font-weight:bold">${amount} ${currency}</td></tr>
      <tr><td style="padding:8px;color:#999">To Address</td><td style="padding:8px;font-size:12px;word-break:break-all">${toAddress}</td></tr>
      <tr><td style="padding:8px;color:#999">Status</td><td style="padding:8px;color:#f0b90b">Pending Review</td></tr>
    </table>
    <p style="color:#999">Processing typically takes 1-24 hours.</p>
  `);
  await send(to, `Withdrawal of ${amount} ${currency} submitted`, html);
}

export async function sendWithdrawalProcessedEmail(to: string, amount: string, currency: string, toAddress: string, txHash?: string) {
  const html = layout('Withdrawal Processed', `
    <h2 style="color:#4caf50">✅ Withdrawal Processed</h2>
    <p>Your withdrawal has been sent on-chain:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Amount Sent</td><td style="padding:8px;color:#4caf50;font-weight:bold">${amount} ${currency}</td></tr>
      <tr><td style="padding:8px;color:#999">To Address</td><td style="padding:8px;font-size:12px;word-break:break-all">${toAddress}</td></tr>
      ${txHash ? `<tr><td style="padding:8px;color:#999">TX Hash</td><td style="padding:8px;font-size:12px;word-break:break-all">${txHash}</td></tr>` : ''}
    </table>
  `);
  await send(to, `Withdrawal of ${amount} ${currency} processed`, html);
}

export async function sendWithdrawalRejectedEmail(to: string, amount: string, currency: string, reason?: string | null) {
  const html = layout('Withdrawal Rejected', `
    <h2 style="color:#f44336">❌ Withdrawal Rejected</h2>
    <p>Your withdrawal request has been rejected and funds have been returned to your balance:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Amount Returned</td><td style="padding:8px;font-weight:bold">${amount} ${currency}</td></tr>
      ${reason ? `<tr><td style="padding:8px;color:#999">Reason</td><td style="padding:8px">${reason}</td></tr>` : ''}
    </table>
    <p>If you have questions, please contact support.</p>
  `);
  await send(to, `Withdrawal of ${amount} ${currency} rejected`, html);
}

// ─── KYC Emails ───────────────────────────────────────────────────────────────

export async function sendKycApprovedEmail(to: string, level: number) {
  const html = layout('KYC Approved', `
    <h2 style="color:#4caf50">✅ KYC Verification Approved</h2>
    <p>Your identity verification has been approved. You are now KYC Level ${level}.</p>
    <p>You can now access higher withdrawal limits and additional features.</p>
  `);
  await send(to, 'KYC verification approved', html);
}

export async function sendKycRejectedEmail(to: string, reason?: string | null) {
  const html = layout('KYC Rejected', `
    <h2 style="color:#f44336">❌ KYC Verification Rejected</h2>
    <p>Your identity verification has been rejected.</p>
    ${reason ? `<p><strong>Reason:</strong> ${reason}</p>` : ''}
    <p>Please resubmit with clear, valid documents.</p>
  `);
  await send(to, 'KYC verification rejected', html);
}

// ─── Login Alert ──────────────────────────────────────────────────────────────

export async function sendLoginAlertEmail(to: string, ip: string, device: string, time: string) {
  const html = layout('New Login Detected', `
    <h2 style="color:#ff9800">⚠️ New Login to Your Account</h2>
    <p>A new login was detected:</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Time</td><td style="padding:8px">${time}</td></tr>
      <tr><td style="padding:8px;color:#999">IP Address</td><td style="padding:8px">${ip}</td></tr>
      <tr><td style="padding:8px;color:#999">Device</td><td style="padding:8px">${device}</td></tr>
    </table>
    <p style="color:#f44336">If this wasn't you, <strong>change your password immediately</strong>.</p>
  `);
  await send(to, 'New login to your BITEGIT account', html);
}

export async function sendPasswordChangedEmail(to: string, changedAt: string, ip?: string | null) {
  const html = layout('Password Changed', `
    <h2 style="color:#4caf50">✅ Password Changed</h2>
    <p>Your BITEGIT account password was changed successfully.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0">
      <tr><td style="padding:8px;color:#999">Changed At</td><td style="padding:8px">${changedAt}</td></tr>
      ${ip ? `<tr><td style="padding:8px;color:#999">IP Address</td><td style="padding:8px">${ip}</td></tr>` : ''}
    </table>
    <p style="color:#f44336">If this wasn't you, contact support immediately and secure your account.</p>
  `);
  await send(to, 'Your BITEGIT password was changed', html);
}

export async function sendSecurityAlertEmail(
  to: string,
  title: string,
  message: string,
  metadata?: Record<string, unknown>
) {
  const rows = metadata
    ? Object.entries(metadata)
        .slice(0, 20)
        .map(
          ([key, value]) =>
            `<tr><td style="padding:8px;color:#999;text-transform:capitalize;">${key}</td><td style="padding:8px">${String(value ?? '-')}</td></tr>`
        )
        .join('')
    : '';

  const html = layout('Security Alert', `
    <h2 style="color:#ff9800">⚠️ ${title}</h2>
    <p>${message}</p>
    ${rows ? `<table style="width:100%;border-collapse:collapse;margin:16px 0">${rows}</table>` : ''}
    <p style="color:#999">This alert was generated by BITEGIT security monitoring.</p>
  `);
  await send(to, `[BITEGIT Security] ${title}`, html);
}
