// PUT /api/payments/providers/default — the provider new payment links go to (v1.5-h). Admin only.
// Body: { provider: 'razorpay' | 'payu' }. Every request answers 404 while PAYU_ENABLED is off; a provider that is
// not connected answers 404 not_connected. Existing links keep their own provider.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { revalidateShop } from '@/lib/commerce/shop-cache';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { isLinkProviderName } from '@/lib/payments/link-provider';
import { payuEnabled } from '@/lib/payments/payu-enabled';
import { PaymentProviderError, setDefaultLinkProvider } from '@/lib/payments/providers';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.payments');
const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    // Switched off: no write path at all (Razorpay is the only provider and nothing stores a default).
    if (!payuEnabled()) return NextResponse.json({ error: t('payuNotEnabled'), code: 'not_enabled' }, { status: 404 });
    const limit = await checkRateLimit(`paymentDefault:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const provider: unknown = await request.json().then((b: { provider?: unknown } | null) => b?.provider, () => null);
    if (!isLinkProviderName(provider)) return NextResponse.json({ error: t('providerNotConnected'), code: 'invalid_provider' }, { status: 400 });
    try {
      await withTenant(tenantOf(ctx), (tx) => setDefaultLinkProvider(tx, ctx.accountId, provider));
    } catch (error) {
      if (error instanceof PaymentProviderError) return NextResponse.json({ error: t('providerNotConnected'), code: 'not_connected' }, { status: 404 });
      throw error;
    }
    revalidateShop(ctx.accountId);
    return NextResponse.json({ default_provider: provider }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
