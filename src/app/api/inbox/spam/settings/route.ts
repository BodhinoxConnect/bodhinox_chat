// GET, PUT /api/inbox/spam/settings (admins and owners: the blocked words are not shown to agents) — the rules that
// move a WhatsApp chat to Spam by themselves (spam-a).
//   PUT body: { detect_links: boolean, detect_repeats: boolean, blocked_words: string[] } (up to 100 words or phrases of
//   2 to 40 characters). Both answer 200 { settings }; 400 { error, code: 'invalid_settings' }; 404 { code:
//   'not_available' } while WHATSAPP_SPAM_PROTECTION_ENABLED is off. CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { spamProtectionEnabled } from '@/lib/inbox/spam/config';
import { parseSpamSettingsInput, readSpamSettings, saveSpamSettings } from '@/lib/inbox/spam/settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const t = getT('Validation.spam');
const headers = { 'Cache-Control': 'private, no-store' };
const notAvailable = () => NextResponse.json({ error: 'Not found', code: 'not_available' }, { status: 404, headers });

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    if (!spamProtectionEnabled()) return notAvailable();
    return NextResponse.json({ settings: await withTenant(tenantOf(ctx), (tx) => readSpamSettings(tx, ctx.accountId)) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!spamProtectionEnabled()) return notAvailable();
    const limit = await checkRateLimit(`spamSettings:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseSpamSettingsInput(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: t('invalid_settings'), code: 'invalid_settings' }, { status: 400, headers });
    const tenant = tenantOf(ctx);
    return NextResponse.json({ settings: await withTenant(tenant, (tx) => saveSpamSettings(tx, tenant, input)) }, { headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
