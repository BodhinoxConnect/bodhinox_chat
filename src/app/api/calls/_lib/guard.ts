// Shared checks for the v2.0-b call routes: agent role -> CSRF/mutation origin -> calls.use -> rate limit,
// in that order. Number access is checked by src/lib/calls/call-actions.ts. Responses are private, no-store.
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse, type AccountContext } from '@/lib/auth/account';
import { requirePermission } from '@/lib/auth/permissions';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import type { Member } from '@/lib/calls/call-actions';
import { CallError } from '@/lib/calls/errors';
import { CALL_ACTION_LIMIT } from '@/lib/calls/limits';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { NoNumberError } from '@/lib/whatsapp/numbers';

export const headers = { 'Cache-Control': 'private, no-store' };

export type Params = { params: Promise<{ id: string }> };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

export const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });

export function failure(error: unknown): Response {
  if (error instanceof CallError) {
    return json({
      error: error.code, code: error.code, ...(error.metaErrorCode !== undefined ? { meta_error_code: error.metaErrorCode } : {}),
    }, error.status);
  }
  if (error instanceof NoNumberError) return json({ error: 'disconnected', code: 'disconnected' }, 409);
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', headers['Cache-Control']);
  return response;
}

/** The call id from the path, or null when it is not a UUID. */
export async function callId(params: Params['params']): Promise<string | null> {
  const id = (await params).id;
  return typeof id === 'string' && UUID.test(id) ? id : null;
}

export const memberOf = (ctx: AccountContext): Member => ({ accountId: ctx.accountId, userId: ctx.userId, role: ctx.role });

export async function callGuard(request: Request): Promise<AccountContext | Response> {
  const ctx = await requireRole('agent');
  await assertMutation(request, await requireSession(request));
  await requirePermission(tenantOf(ctx), 'calls.use');
  const limit = await checkRateLimit(`calls:action:${ctx.userId}`, CALL_ACTION_LIMIT);
  if (!limit.success) return rateLimitResponse(limit);
  return ctx;
}
