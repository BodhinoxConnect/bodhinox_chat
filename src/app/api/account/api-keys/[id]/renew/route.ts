// ============================================================
// POST /api/account/api-keys/[id]/renew — a new secret for a key (v3.2-c, API_KEY_EXPIRY_ENABLED).
//
// Body: { "expiresInDays": number | null } (required; null = the key does not expire). The old secret
// keeps working for 24 hours (src/lib/api-keys/renew.ts). Admin+, enforced here and by the `api_keys`
// write policy, and written to the audit log. The new secret is in this response and nowhere else.
// Switch off: 404.
// ============================================================

import { NextResponse } from 'next/server';

import { apiKeyExpiryEnabled } from '@/lib/api-keys/flag';
import { renewApiKey } from '@/lib/api-keys/renew';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { requirePlanFeature } from '@/lib/billing/feature-gate';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Api');

/** The same ceiling as a new key (../../route.ts). */
const MAX_EXPIRY_DAYS = 365;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => NextResponse.json({ error: t('account.apiKeys.notFoundOrInactive') }, { status: 404 });

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!apiKeyExpiryEnabled()) return notFound();
  try {
    const ctx = await requireRole('admin');

    const limit = await checkRateLimit(`admin:apiKeyRenew:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const tenant = { accountId: ctx.accountId, userId: ctx.userId, role: ctx.role };
    await requirePlanFeature(tenant, 'api_access');

    const { id } = await params;
    if (!UUID.test(id)) return notFound();

    const body = (await request.json().catch(() => null)) as { expiresInDays?: unknown } | null;
    const raw = body?.expiresInDays;
    // Below one day would round down to a key that is already expired.
    if (raw !== null && !(typeof raw === 'number' && Number.isFinite(raw) && raw >= 1)) {
      return NextResponse.json({ error: t('account.apiKeys.expiryInvalid') }, { status: 400 });
    }
    const days = raw === null ? null : Math.min(Math.floor(raw), MAX_EXPIRY_DAYS);

    let renewed: Awaited<ReturnType<typeof renewApiKey>>;
    try {
      renewed = await renewApiKey(tenant, id, days);
    } catch {
      // Not the error itself: a database error can quote the statement's values.
      console.error('[POST /api/account/api-keys/[id]/renew] renewal failed');
      return NextResponse.json({ error: t('account.apiKeys.renewFailed') }, { status: 500 });
    }
    if (!renewed) return notFound();

    return NextResponse.json({
      key: renewed.key,
      // Plaintext — shown to the admin exactly once.
      plaintext: renewed.plaintext,
      previous_secret_expires_at: renewed.key.previous_key_expires_at,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
