// GET    /api/payments/payu/settings — whether PayU is connected (any member). { enabled: false } while
//        PAYU_ENABLED is off (the card is hidden).
// PUT    /api/payments/payu/settings — connect or replace PayU (admin), after PayU's OAuth accepts the client.
//        Body: { merchant_key, salt, client_id, client_secret, merchant_id, mode }. 404 while switched off.
// DELETE /api/payments/payu/settings — disconnect (admin). 404 while switched off.
// The salt and client secret are encrypted at rest and never returned. The salt cannot be tested here:
// the first verified webhook proves it (see the runbook).

import { NextResponse } from 'next/server';

import { getCurrentAccount, requireRole, toErrorResponse } from '@/lib/auth/account';
import { appOrigin } from '@/lib/auth/csrf';
import { tenantOf } from '@/lib/audience/http';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { payuEnabled } from '@/lib/payments/payu-enabled';
import { testCredentials } from '@/lib/payments/payu';
import { deletePaymentProvider, getPaymentProvider, PaymentProviderError, savePayuProvider, type PaymentProviderPublic } from '@/lib/payments/providers';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.payments');
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: t('payuNotEnabled'), code: 'not_enabled' }, { status: 404, headers });

export interface PayuSettingsBody {
  enabled: true;
  connected: boolean;
  mode: 'test' | 'live' | null;
  merchant_key: string | null;
  merchant_id: string | null;
  connected_at: string | null;
  is_default: boolean;
  /** The provider new links go to: 'payu' only when it is connected and the default. */
  default_provider: 'razorpay' | 'payu' | null;
  razorpay_connected: boolean;
  /** Paste into the PayU Dashboard → Webhooks (Successful and Failed payment events). */
  webhook_url: string;
}

function webhookUrl(accountId: string): string {
  let origin = 'http://localhost:3000';
  try { origin = appOrigin(); } catch { /* unset in some local setups */ }
  return `${origin}/api/payments/payu/webhook/${accountId}`;
}

function settingsBody(accountId: string, payu: PaymentProviderPublic | null, razorpay: PaymentProviderPublic | null): PayuSettingsBody {
  const defaultProvider = payu && (payu.is_default || !razorpay) ? 'payu' : razorpay ? 'razorpay' : null;
  return {
    enabled: true,
    connected: !!payu,
    mode: payu?.mode ?? null,
    merchant_key: payu?.key_id ?? null,
    merchant_id: payu?.merchant_id ?? null,
    connected_at: payu ? new Date(payu.connected_at).toISOString() : null,
    is_default: payu?.is_default ?? false,
    default_provider: defaultProvider,
    razorpay_connected: !!razorpay,
    webhook_url: webhookUrl(accountId),
  };
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    if (!payuEnabled()) return NextResponse.json({ enabled: false }, { headers });
    const [payu, razorpay] = await withTenant(tenantOf(ctx), async (tx) =>
      [await getPaymentProvider(tx, ctx.accountId, 'payu'), await getPaymentProvider(tx, ctx.accountId, 'razorpay')] as const);
    return NextResponse.json(settingsBody(ctx.accountId, payu, razorpay), { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

const text = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : null;

export async function PUT(request: Request) {
  try {
    if (!payuEnabled()) return notFound();
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`payuSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    let input: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      input = parsed as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: t('payuInvalidSettings'), code: 'invalid_settings' }, { status: 400 });
    }
    const merchantKey = text(input.merchant_key, 50);
    const salt = text(input.salt, 200);
    const clientId = text(input.client_id, 200);
    const clientSecret = text(input.client_secret, 200);
    const merchantId = text(input.merchant_id, 20);
    const mode = input.mode === 'test' || input.mode === 'live' ? input.mode : null;
    if (!merchantKey || !/^[A-Za-z0-9]{1,50}$/.test(merchantKey) || !salt || !clientId || !clientSecret
      || !merchantId || !/^\d{1,20}$/.test(merchantId) || !mode) {
      return NextResponse.json({ error: t('payuInvalidSettings'), code: 'invalid_settings' }, { status: 400 });
    }

    const check = await testCredentials({ clientId, clientSecret, mode });
    if (!check.ok) {
      return check.reason === 'auth'
        ? NextResponse.json({ error: t('payuKeyRejected'), code: 'auth' }, { status: 400 })
        : NextResponse.json({ error: t('providerUnreachable'), code: 'unreachable' }, { status: 502 });
    }
    const [payu, razorpay] = await withTenant(tenantOf(ctx), async (tx) => {
      const saved = await savePayuProvider(tx, ctx.accountId, { merchantKey, salt, clientId, clientSecret, merchantId, mode });
      return [saved, await getPaymentProvider(tx, ctx.accountId, 'razorpay')] as const;
    });
    revalidateShop(ctx.accountId); // how a buyer can pay is said on shop pages
    return NextResponse.json(settingsBody(ctx.accountId, payu, razorpay), { headers });
  } catch (error) {
    if (error instanceof PaymentProviderError) return NextResponse.json({ error: t('payuInvalidSettings'), code: 'invalid_settings' }, { status: 400 });
    return toErrorResponse(error);
  }
}

export async function DELETE() {
  try {
    if (!payuEnabled()) return notFound();
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`payuSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const removed = await withTenant(tenantOf(ctx), (tx) => deletePaymentProvider(tx, ctx.accountId, 'payu'));
    revalidateShop(ctx.accountId);
    return NextResponse.json({ removed }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
