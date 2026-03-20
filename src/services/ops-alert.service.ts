import { isSmtpConfigured, sendSecurityAlertEmail } from './email.service';

type AlertSeverity = 'info' | 'warning' | 'critical';

async function sendWebhookAlert(title: string, body: string, severity: AlertSeverity, metadata?: Record<string, unknown>) {
  const webhookUrl = String(process.env.SECURITY_ALERT_WEBHOOK_URL || '').trim();
  if (!webhookUrl) {
    return false;
  }

  const text = [
    `*${title}*`,
    body,
    metadata ? `\`\`\`${JSON.stringify(metadata, null, 2)}\`\`\`` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const response = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text,
      severity,
    }),
  });

  return response.ok;
}

export async function sendOpsSecurityAlert(params: {
  title: string;
  body: string;
  severity?: AlertSeverity;
  metadata?: Record<string, unknown>;
}) {
  const severity = params.severity ?? 'warning';
  const emailRecipients = String(process.env.SECURITY_ALERT_EMAILS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  await Promise.allSettled([
    sendWebhookAlert(params.title, params.body, severity, params.metadata),
    ...(isSmtpConfigured() && emailRecipients.length > 0
      ? emailRecipients.map((recipient) => sendSecurityAlertEmail(recipient, params.title, params.body, params.metadata))
      : []),
  ]);
}
