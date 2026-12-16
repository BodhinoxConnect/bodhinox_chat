// GET /api/payments/whatsapp-pay/configs — WhatsApp Pay settings per number (admin).
//     -> { razorpay_connected, numbers: [{ whatsapp_config_id, display_name, display_phone_number, connected, config }] }
// PUT /api/payments/whatsapp-pay/configs — save one number's settings (admin; "Check again" is the same PUT).
//     { whatsapp_config_id, enabled, configuration_name, goods_type, importer_name, importer_address, country_of_origin? }
//     With enabled, the configuration name is checked with Meta first (422 config_not_found when it does not exist).
// Both answer 404 { code: 'whatsapp_pay_disabled' } while WHATSAPP_PAY_ENABLED is off.

import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { readJsonObject } from '@/lib/payments/http';
import { listPayConfigs, savePayConfig, validateConfigInput } from '@/lib/payments/whatsapp-pay/configs';
import { whatsappPayEnabled } from '@/lib/payments/whatsapp-pay/enabled';
import { payErrorResponse, WhatsAppPayError } from '@/lib/payments/whatsapp-pay/errors';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };
const disabled = () => NextResponse.json({ code: 'whatsapp_pay_disabled' }, { status: 404, headers });

export async function GET() {
  try {
    const ctx = await requireRole('admin');
    if (!whatsappPayEnabled()) return disabled();
    const result = await withTenant(tenantOf(ctx), (tx) => listPayConfigs(tx, ctx.accountId));
    return NextResponse.json(result, { headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!whatsappPayEnabled()) return disabled();
    const limit = await checkRateLimit(`waPayConfig:${ctx.accountId}`, { limit: 20, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const body = await readJsonObject(request);
    if (!body) throw new WhatsAppPayError('invalid_config');
    const config = await savePayConfig(tenantOf(ctx), validateConfigInput(body));
    return NextResponse.json({ config }, { headers });
  } catch (error) {
    return payErrorResponse(error);
  }
}
