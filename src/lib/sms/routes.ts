// v2.3-a: shared by the /api/sms routes. The guards are the CRM settings ones (admin, and for a change a live session, Origin and CSRF proof
// and a rate limit). Every answer is private, no-store; a refusal is a fixed code, never a key, a number or the provider's text.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { smsEnabled } from './config';
import type { SmsActor } from './connection';
import { SmsRequestError } from './errors';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
export const MAX_SMS_BODY = 16 * 1024;
export const smsJson = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });

/** The JSON body, at most 16 KB; anything else is a 400 invalid_request. */
export async function readSmsBody(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_SMS_BODY) throw new SmsRequestError('invalid_request');
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_SMS_BODY) throw new SmsRequestError('invalid_request');
  try { return JSON.parse(text || 'null'); } catch { throw new SmsRequestError('invalid_request'); }
}

/** Runs one route: 404 while the switch is off, then the guard, then the work; errors as fixed codes. */
export async function smsRoute(request: Request, guard: (request: Request) => Promise<SmsActor | NextResponse>,
  work: (actor: SmsActor) => Promise<NextResponse>, options: { whileOff?: boolean } = {}): Promise<NextResponse> {
  if (!smsEnabled() && !options.whileOff) return smsJson({ error: 'Not found', code: 'not_found' }, 404);
  try {
    const actor = await guard(request);
    return actor instanceof NextResponse ? actor : await work(actor);
  } catch (error) {
    if (error instanceof SmsRequestError) return smsJson({ code: error.code, ...(error.variable ? { variable: error.variable } : {}) }, error.status);
    const response = toErrorResponse(error);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
}
/** An admin's change with a JSON body. */
export const smsChange = (request: Request, work: (actor: SmsActor, body: unknown) => Promise<NextResponse>) =>
  smsRoute(request, crmAdminMutation, async (actor) => work(actor, await readSmsBody(request)));
