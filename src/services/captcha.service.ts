type CaptchaProvider = 'disabled' | 'turnstile' | 'hcaptcha' | 'recaptcha' | 'custom';

export interface CaptchaVerificationResult {
  success: boolean;
  provider: CaptchaProvider;
  reason?: string;
}

function getProvider(): CaptchaProvider {
  const provider = String(process.env.CAPTCHA_PROVIDER || '').trim().toLowerCase();
  if (!provider || provider === 'disabled' || provider === 'none') return 'disabled';
  if (provider === 'turnstile') return 'turnstile';
  if (provider === 'hcaptcha') return 'hcaptcha';
  if (provider === 'recaptcha') return 'recaptcha';
  return 'custom';
}

function protectedActions() {
  return String(process.env.CAPTCHA_PROTECTED_ACTIONS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

export function isCaptchaEnforcedFor(action: string) {
  const provider = getProvider();
  if (provider === 'disabled') return false;

  const actions = protectedActions();
  if (actions.length === 0) {
    return true;
  }

  return actions.includes(action.toLowerCase());
}

export async function verifyCaptchaToken(input: {
  token: string;
  action: string;
  ipAddress?: string | null;
}): Promise<CaptchaVerificationResult> {
  const provider = getProvider();
  if (provider === 'disabled') {
    return { success: true, provider };
  }

  const token = String(input.token || '').trim();
  if (!token) {
    return { success: false, provider, reason: 'missing_token' };
  }

  try {
    if (provider === 'turnstile') {
      const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
      if (!secret) return { success: false, provider, reason: 'turnstile_not_configured' };

      const body = new URLSearchParams({
        secret,
        response: token,
      });
      if (input.ipAddress) body.set('remoteip', input.ipAddress);

      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      return {
        success: Boolean(payload.success),
        provider,
        reason: Array.isArray(payload['error-codes']) ? String(payload['error-codes'][0] || '') : undefined,
      };
    }

    if (provider === 'hcaptcha') {
      const secret = String(process.env.HCAPTCHA_SECRET_KEY || '').trim();
      if (!secret) return { success: false, provider, reason: 'hcaptcha_not_configured' };

      const body = new URLSearchParams({
        secret,
        response: token,
      });
      if (input.ipAddress) body.set('remoteip', input.ipAddress);

      const response = await fetch('https://hcaptcha.com/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      return {
        success: Boolean(payload.success),
        provider,
        reason: Array.isArray(payload['error-codes']) ? String(payload['error-codes'][0] || '') : undefined,
      };
    }

    if (provider === 'recaptcha') {
      const secret = String(process.env.RECAPTCHA_SECRET_KEY || '').trim();
      if (!secret) return { success: false, provider, reason: 'recaptcha_not_configured' };

      const body = new URLSearchParams({
        secret,
        response: token,
      });
      if (input.ipAddress) body.set('remoteip', input.ipAddress);

      const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      });
      const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
      return {
        success: Boolean(payload.success),
        provider,
        reason: Array.isArray(payload['error-codes']) ? String(payload['error-codes'][0] || '') : undefined,
      };
    }

    const baseUrl = String(process.env.CAPTCHA_VERIFY_URL || '').trim();
    const apiKey = String(process.env.CAPTCHA_VERIFY_API_KEY || '').trim();
    if (!baseUrl) return { success: false, provider, reason: 'custom_captcha_not_configured' };

    const response = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        token,
        action: input.action,
        ipAddress: input.ipAddress ?? null,
      }),
    });
    const payload = await response.json().catch(() => ({})) as Record<string, unknown>;
    return {
      success: response.ok && Boolean(payload.success),
      provider,
      reason: response.ok ? undefined : String(payload.reason || 'custom_captcha_failed'),
    };
  } catch (error: any) {
    return {
      success: false,
      provider,
      reason: error?.message || 'captcha_verification_failed',
    };
  }
}
