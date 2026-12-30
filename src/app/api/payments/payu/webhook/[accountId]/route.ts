// POST /api/payments/payu/webhook/{accountId} — PayU payment webhooks for one workspace (v1.5-h, behind
// PAYU_ENABLED; 404 while it is off). Public (no session): the form-urlencoded body carries PayU's SHA-512
// reverse hash made with the workspace's salt, and its key must be the workspace's merchant key.
// Set up in the PayU Dashboard → Webhooks: URL https://<APP_URL>/api/payments/payu/webhook/<accountId>,
// Successful and Failed payment events.
//
// Nothing here settles money: the job re-reads the link and its transactions from PayU with the workspace's
// own OAuth credentials first. The verified delivery is recorded once (webhook_receipts) and its job queued
// in the same transaction before the 200, so a crash after the acknowledgment loses nothing and a
// redelivery changes nothing. Bodies, customer details and secrets are never logged or stored.

import { NextResponse } from 'next/server';

import { getWorkerPrisma } from '@/lib/db/prisma';
import { claimWebhookReceipt } from '@/lib/commerce/webhook-receipts';
import { paymentEventTriggersEnabled } from '@/lib/events/payment-events-flag';
import { PAYU_EVENT_JOB, queueFailedPaymentCheckTx } from '@/lib/payments/links';
import { payuEnabled } from '@/lib/payments/payu-enabled';
import { loadPayuSecrets, PaymentProviderError } from '@/lib/payments/providers';
import { parsePayuWebhook, verifyPayuWebhookHash } from '@/lib/payments/payu';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export const runtime = 'nodejs';

const MAX_BYTES = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Per account: PayU retries failed deliveries, but never at this rate. */
const WEBHOOK_LIMIT = { limit: 300, windowMs: 60_000 };
const HANDLED = new Set(['success', 'failure', 'pending']);

async function readBody(request: Request): Promise<string | null> {
  if (Number(request.headers.get('content-length')) > MAX_BYTES) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    bytes += item.value.byteLength;
    if (bytes > MAX_BYTES) { await reader.cancel(); return null; }
    chunks.push(item.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const unauthorized = () => new Response('Invalid signature', { status: 401 });

/** The form fields, or null when the body is not a urlencoded form. */
function formOf(request: Request, raw: string): Record<string, string> | null {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/x-www-form-urlencoded\b/i.test(type) || !raw.includes('=')) return null;
  const params: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw)) if (key.length <= 64) params[key] = value;
  return params;
}

export async function POST(request: Request, context: { params: Promise<{ accountId: string }> }) {
  if (!payuEnabled()) return new Response('Not found', { status: 404 });
  const { accountId } = await context.params;
  // An unknown account looks exactly like a bad hash.
  if (!UUID.test(accountId)) return unauthorized();
  const limit = await checkRateLimit(`payuWebhook:${accountId}`, WEBHOOK_LIMIT);
  if (!limit.success) return rateLimitResponse(limit);
  const raw = await readBody(request);
  if (raw === null) return new Response('Invalid body', { status: 400 });
  const params = formOf(request, raw);
  if (!params) return new Response('Invalid body', { status: 400 });

  let secrets: Awaited<ReturnType<typeof loadPayuSecrets>>;
  try {
    secrets = await loadPayuSecrets(accountId);
  } catch (error) {
    if (error instanceof PaymentProviderError) return unauthorized();
    return new Response('Unavailable', { status: 500 });
  }
  // The posted key must be this workspace's merchant key, and the hash must be made with its salt.
  if (!verifyPayuWebhookHash(params, secrets.merchantKey, secrets.salt)) return unauthorized();

  const event = parsePayuWebhook(params);
  // Anything else (a refund or dispute event, an unknown status) is acknowledged and ignored.
  if (!event || !HANDLED.has(event.status)) return NextResponse.json({ ok: true });

  // Ids, statuses and the amount only: no email, phone, name or address.
  const payload = { accountId, ...event };
  try {
    await getWorkerPrisma().$transaction(async (tx) => {
      // Namespaced by account, so one PayU merchant connected to two workspaces reaches each separately.
      const receipt = await claimWebhookReceipt(tx, { provider: 'payu', receiptId: `${accountId}:${event.mihpayid}:${event.status}`, payload });
      if (receipt.duplicate) return;
      await tx.$executeRaw`INSERT INTO jobs(type,tenant_id,payload,dedupe_key)
        VALUES(${PAYU_EVENT_JOB},${accountId}::uuid,${JSON.stringify({ receiptId: receipt.id })}::jsonb,${`payu-event:${receipt.id}`})
        ON CONFLICT(dedupe_key) DO NOTHING`;
      // Backlog 348: ten minutes later, whether our link is still unpaid (src/lib/payments/payment-failed.ts).
      if (event.status === 'failure' && event.udf1 && paymentEventTriggersEnabled()) await queueFailedPaymentCheckTx(tx, accountId, receipt.id);
    });
  } catch {
    // Not acknowledged, so PayU delivers it again.
    return new Response('Unavailable', { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
