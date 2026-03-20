type AmlStatus = 'clear' | 'review' | 'blocked' | 'skipped' | 'error';

export interface AmlScreeningInput {
  userId: string;
  currency: string;
  network: string;
  address: string;
  amount: number;
  ipAddress: string;
}

export interface AmlScreeningResult {
  provider: string;
  status: AmlStatus;
  riskScore: number;
  reasons: string[];
  raw: Record<string, unknown>;
}

function normalizeProviderName(value: string | undefined) {
  return String(value || '').trim().toLowerCase();
}

function clampRiskScore(score: number) {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function parseProviderStatus(value: unknown): AmlStatus {
  const normalized = String(value || '').trim().toLowerCase();
  if (['clear', 'pass', 'approved', 'low_risk'].includes(normalized)) return 'clear';
  if (['review', 'manual_review', 'pending_review', 'medium_risk'].includes(normalized)) return 'review';
  if (['blocked', 'reject', 'rejected', 'denied', 'high_risk', 'sanctioned'].includes(normalized)) return 'blocked';
  if (['skipped', 'disabled'].includes(normalized)) return 'skipped';
  return 'error';
}

function sanitizeReasons(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .slice(0, 20);
}

async function callCustomProvider(input: AmlScreeningInput, providerBaseUrl: string, apiKey: string): Promise<AmlScreeningResult> {
  const endpoint = `${providerBaseUrl.replace(/\/+$/, '')}/screen`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      userId: input.userId,
      asset: input.currency,
      network: input.network,
      address: input.address,
      amount: input.amount,
      ipAddress: input.ipAddress,
    }),
  });

  const raw = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`AML provider request failed with status ${response.status}`);
  }

  return {
    provider: 'custom',
    status: parseProviderStatus((raw as Record<string, unknown>).status),
    riskScore: clampRiskScore(Number((raw as Record<string, unknown>).riskScore ?? 0)),
    reasons: sanitizeReasons((raw as Record<string, unknown>).reasons),
    raw: raw as Record<string, unknown>,
  };
}

export async function screenWithdrawalAddress(input: AmlScreeningInput): Promise<AmlScreeningResult> {
  const provider = normalizeProviderName(process.env.AML_PROVIDER);
  if (!provider || provider === 'disabled' || provider === 'none') {
    return {
      provider: 'disabled',
      status: 'skipped',
      riskScore: 0,
      reasons: [],
      raw: {},
    };
  }

  const apiKey = String(process.env.AML_PROVIDER_API_KEY || '').trim();
  const baseUrl = String(process.env.AML_PROVIDER_BASE_URL || '').trim();

  if (provider === 'mock') {
    const reasons: string[] = [];
    let riskScore = 0;

    if (input.amount >= 10_000) {
      riskScore += 70;
      reasons.push('mock_large_transfer');
    } else if (input.amount >= 2_500) {
      riskScore += 35;
      reasons.push('mock_elevated_transfer');
    }

    if (/^T[A-Za-z0-9]{33}$/.test(input.address) === false && input.network === 'TRC20') {
      riskScore += 15;
      reasons.push('mock_unusual_trc20_address_shape');
    }

    const status: AmlStatus = riskScore >= 85 ? 'blocked' : riskScore >= 45 ? 'review' : 'clear';

    return {
      provider: 'mock',
      status,
      riskScore: clampRiskScore(riskScore),
      reasons,
      raw: {
        mode: 'mock',
      },
    };
  }

  if (!apiKey || !baseUrl) {
    return {
      provider,
      status: 'skipped',
      riskScore: 0,
      reasons: ['aml_provider_not_configured'],
      raw: {},
    };
  }

  try {
    switch (provider) {
      case 'custom':
      case 'chainalysis':
      case 'trmlabs': {
        const result = await callCustomProvider(input, baseUrl, apiKey);
        return {
          ...result,
          provider,
        };
      }
      default:
        return {
          provider,
          status: 'skipped',
          riskScore: 0,
          reasons: ['unsupported_aml_provider'],
          raw: {},
        };
    }
  } catch (error: any) {
    return {
      provider,
      status: 'error',
      riskScore: 0,
      reasons: [error?.message || 'aml_provider_error'],
      raw: {},
    };
  }
}
