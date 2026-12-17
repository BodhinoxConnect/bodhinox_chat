// "Block on WhatsApp" for the customer of one WhatsApp chat, on that chat's number (spam-a, src/lib/whatsapp/user-block.ts).
//   GET ?conversation_id= (agents and above): 200 { state: none | blocking | blocked | unblocking | unblocked | failed |
//     unknown, error_code }.
//   POST { conversation_id, action: 'block' | 'unblock' } (admins and owners): 202 { state } once the request, its one
//     job and the audit row are committed; 409 { code: window_closed | in_progress | no_phone | no_number }.
//   404 for a chat the member may not see, and (code 'not_available') while WHATSAPP_BLOCK_USERS_ENABLED is off.
//   CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { withTenant } from '@/lib/db/tenant';
import { whatsappBlockEnabled } from '@/lib/inbox/spam/config';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isUuid } from '@/lib/inbox/saved-filters';
import { readWhatsAppBlock, requestWhatsAppBlock } from '@/lib/whatsapp/user-block';

const headers = { 'Cache-Control': 'private, no-store' };
const refuse = (status: number, error: string, code?: string) =>
  NextResponse.json({ error, ...(code ? { code } : {}) }, { status, headers });

export async function GET(request: Request) {
  try {
    const ctx = await requireRole('agent');
    if (!whatsappBlockEnabled()) return refuse(404, 'Not found', 'not_available');
    const id = new URL(request.url).searchParams.get('conversation_id');
    if (!isUuid(id)) return refuse(400, 'Invalid request', 'invalid_request');
    const status = await withTenant(tenantOf(ctx), (tx) => readWhatsAppBlock(tx, ctx.accountId, id));
    return status ? NextResponse.json(status, { headers }) : refuse(404, 'Conversation not found');
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');
    if (!whatsappBlockEnabled()) return refuse(404, 'Not found', 'not_available');
    const limit = await checkRateLimit(`whatsappBlock:${ctx.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const body = (await request.json().catch(() => null)) as { conversation_id?: unknown; action?: unknown } | null;
    const id = body?.conversation_id, action = body?.action;
    if (!isUuid(id) || (action !== 'block' && action !== 'unblock')) return refuse(400, 'Invalid request', 'invalid_request');
    const tenant = tenantOf(ctx);
    const result = await withTenant(tenant, (tx) => requestWhatsAppBlock(tx, tenant, id, action));
    if (!result) return refuse(404, 'Conversation not found');
    return 'refused' in result ? refuse(409, 'Not possible now', result.refused) : NextResponse.json(result, { status: 202, headers });
  } catch (error) {
    return toErrorResponse(error);
  }
}
