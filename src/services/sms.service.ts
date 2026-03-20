/**
 * SMS OTP Service
 * ───────────────
 * Supports Twilio (primary) and MSG91 (fallback/India).
 * Generates 6-digit OTP, stores in DB with 10-min expiry.
 *
 * Env vars needed (one of):
 *   TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER
 *   MSG91_API_KEY, MSG91_SENDER_ID, MSG91_TEMPLATE_ID
 */

import prisma from '../config/database';

// ─── OTP Generator ────────────────────────────────────────────────────────────

function generateOtp(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// ─── Send OTP via Twilio ──────────────────────────────────────────────────────

async function sendViaTwilio(phone: string, message: string): Promise<void> {
  const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER } = process.env;
  if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_FROM_NUMBER) {
    throw new Error('Twilio not configured');
  }

  const url  = `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`;
  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString('base64');

  const body = new URLSearchParams({
    From: TWILIO_FROM_NUMBER,
    To:   phone,
    Body: message,
  });

  const res = await fetch(url, {
    method:  'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type':  'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(`Twilio error: ${(err as any).message || res.statusText}`);
  }
}

// ─── Send OTP via MSG91 (good for India) ─────────────────────────────────────

async function sendViaMSG91(phone: string, otp: string): Promise<void> {
  const { MSG91_API_KEY, MSG91_TEMPLATE_ID, MSG91_SENDER_ID } = process.env;
  if (!MSG91_API_KEY || !MSG91_TEMPLATE_ID) throw new Error('MSG91 not configured');

  // MSG91 OTP API v5
  const res = await fetch('https://control.msg91.com/api/v5/otp', {
    method:  'POST',
    headers: {
      'Content-Type': 'application/json',
      'authkey':      MSG91_API_KEY,
    },
    body: JSON.stringify({
      template_id: MSG91_TEMPLATE_ID,
      mobile:      phone.replace('+', ''),
      authkey:     MSG91_API_KEY,
      otp,
      sender:      MSG91_SENDER_ID || 'BITGIT',
    }),
  });

  const data = await res.json().catch(() => ({})) as any;
  if (data.type !== 'success') {
    throw new Error(`MSG91 error: ${data.message || 'unknown'}`);
  }
}

// ─── Main: Create + Send OTP ──────────────────────────────────────────────────

export async function sendPhoneOtp(
  phone:  string,
  type:   'phone_verify' | 'login' | 'withdraw' | 'sensitive_action',
  userId?: string
): Promise<void> {
  // Rate limit: max 3 OTPs per phone per 10 minutes
  const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000);
  const recentCount = await prisma.otpRecord.count({
    where: {
      target:    phone,
      type,
      createdAt: { gte: tenMinAgo },
    },
  });
  if (recentCount >= 3) {
    throw new Error('Too many OTP requests. Please wait 10 minutes.');
  }

  const otp       = generateOtp();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min

  // Invalidate old unused OTPs
  await prisma.otpRecord.updateMany({
    where: { target: phone, type, used: false },
    data:  { used: true },
  });

  // Create new OTP record
  await prisma.otpRecord.create({
    data: { userId, target: phone, type, code: otp, expiresAt },
  });

  const message = `Your BITEGIT OTP is: ${otp}. Valid for 10 minutes. Do not share with anyone.`;

  // Try Twilio first, fallback to MSG91
  if (process.env.TWILIO_ACCOUNT_SID) {
    await sendViaTwilio(phone, message);
  } else if (process.env.MSG91_API_KEY) {
    await sendViaMSG91(phone, otp);
  } else {
    // Dev mode: just log (no SMS provider configured)
    console.log(`📱 [DEV] OTP for ${phone} (${type}): ${otp}`);
  }
}

// ─── Verify OTP ───────────────────────────────────────────────────────────────

export async function verifyPhoneOtp(
  phone: string,
  type:  'phone_verify' | 'login' | 'withdraw' | 'sensitive_action',
  code:  string
): Promise<boolean> {
  const record = await prisma.otpRecord.findFirst({
    where: {
      target:    phone,
      type,
      code,
      used:      false,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
  });

  if (!record) return false;

  // Mark as used
  await prisma.otpRecord.update({
    where: { id: record.id },
    data:  { used: true },
  });

  return true;
}
