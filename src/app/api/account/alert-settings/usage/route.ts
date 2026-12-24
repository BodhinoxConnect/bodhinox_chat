// GET /api/account/alert-settings/usage (admins and owners): the workspace's usage alert levels, who gets them and
//   the monthly estimated WhatsApp charges alert:
//   200 { settings: { thresholds, recipients, spend_alert_amount, spend_alert_currency }, defaults, limits,
//   admins: [{ user_id, name, role }], spend: { currency, month_to_date, synced_at } }. recipients null = every
//   owner and admin. Admins only, as WhatsApp costs are.
// PUT (admins and owners): { thresholds: number[], recipients: string[] | null, spend_alert_amount: number | null }
//   replaces them. 100 is always added; recipients must be live owners or admins of this workspace; the currency
//   comes from Meta's figures. Same answer. Writes one audit row (no people, no amount).
//   400 { error, code: invalid_thresholds | invalid_recipients | invalid_amount | no_cost_data }.
//   CSRF/mutation origin is enforced by src/proxy.ts. Behind USAGE_ALERT_SETTINGS_ENABLED (404 when off,
//   before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { DEFAULT_USAGE_ALERT_THRESHOLDS, MAX_USAGE_ALERT_THRESHOLDS, MIN_USAGE_ALERT_THRESHOLD } from '@/lib/billing/entitlements-catalogue';
import {
  loadUsageAlertSettings,
  MAX_USAGE_ALERT_RECIPIENTS,
  parseUsageAlertSettingsInput,
  saveUsageAlertSettings,
  usageAlertSettingsEnabled,
  UsageAlertSettingsError,
  type UsageAlertSettings,
} from '@/lib/billing/usage-alert-settings';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const off = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });
const answer = (view: UsageAlertSettings) => NextResponse.json({
  ...view,
  defaults: { thresholds: DEFAULT_USAGE_ALERT_THRESHOLDS },
  limits: { max_thresholds: MAX_USAGE_ALERT_THRESHOLDS, min_threshold: MIN_USAGE_ALERT_THRESHOLD, max_recipients: MAX_USAGE_ALERT_RECIPIENTS },
}, { headers });

export async function GET() {
  if (!usageAlertSettingsEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    return answer(await loadUsageAlertSettings(tenantOf(ctx)));
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  if (!usageAlertSettingsEnabled()) return off();
  try {
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`usageAlertSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseUsageAlertSettingsInput(await request.json().catch(() => null));
    return answer(await saveUsageAlertSettings(tenantOf(ctx), input));
  } catch (error) {
    if (error instanceof UsageAlertSettingsError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
