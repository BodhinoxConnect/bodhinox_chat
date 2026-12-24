// v2.0-a WhatsApp calling switch for one number. 404 on every method while WHATSAPP_CALLING_ENABLED is off.
// GET  /api/whatsapp/numbers/[id]/calling  any member: { calling: { enabled, state, meta_status, eligible, reason,
//      last_error_code, last_synced_at } } from the database only.
// PUT  { enabled: boolean }  admins with calls.settings: turn calling on or off on Meta (an outbound intent:
//      the claim commits first; an unclear result is left 'uncertain' and never re-sent).
// POST  admins with calls.settings: Check, i.e. read Meta's current setting and record it.
// The access token never leaves the server; responses carry ids, booleans and enums.

import { NextResponse } from 'next/server';
import { z } from 'zod';

import { getCurrentAccount, requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { withTenant } from '@/lib/db/tenant';
import { getT } from '@/lib/i18n/translate';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { callingEnabled } from '@/lib/whatsapp/calling/flag';
import { CallingError, getCallingState, recheckCalling, setCalling, type CallingState } from '@/lib/whatsapp/calling/settings';
import { NoNumberError } from '@/lib/whatsapp/numbers';

const tn = getT('whatsappNumbers');
const headers = { 'Cache-Control': 'private, no-store' };
const bodySchema = z.object({ enabled: z.boolean() }).strict();

type Params = { params: Promise<{ id: string }> };

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });
const ok = (calling: CallingState) => NextResponse.json({ calling }, { headers });

function failure(error: unknown): NextResponse {
  if (error instanceof NoNumberError) {
    return NextResponse.json({ error: tn(error.messageKey.replace(/^whatsappNumbers\./, '')) },
      { status: error.reason === 'disconnected' ? 409 : 404, headers });
  }
  if (error instanceof CallingError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
  return toErrorResponse(error);
}

/** Admin + CSRF + calls.settings + rate limit, in that order. */
async function adminGuard(request: Request): Promise<AccountContext | Response> {
  const ctx = await requireRole('admin');
  await assertMutation(request, await requireSession(request));
  await requirePermission(tenantOf(ctx), 'calls.settings');
  const limit = await checkRateLimit(`callingSettings:${ctx.userId}`, RATE_LIMITS.adminAction);
  if (!limit.success) return rateLimitResponse(limit);
  return ctx;
}

export async function GET(_request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await getCurrentAccount();
    const id = (await params).id;
    return ok(await withTenant(tenantOf(ctx), (tx) => getCallingState(tx, ctx.accountId, id)));
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await adminGuard(request);
    if (ctx instanceof Response) return ctx;
    const parsed = bodySchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: tn('calling.errors.invalid'), code: 'invalid' }, { status: 400, headers });
    return ok(await setCalling({ ...tenantOf(ctx), userId: ctx.userId }, (await params).id, parsed.data.enabled));
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  if (!callingEnabled()) return notFound();
  try {
    const ctx = await adminGuard(request);
    if (ctx instanceof Response) return ctx;
    return ok(await recheckCalling({ ...tenantOf(ctx), userId: ctx.userId }, (await params).id));
  } catch (error) {
    return failure(error);
  }
}
