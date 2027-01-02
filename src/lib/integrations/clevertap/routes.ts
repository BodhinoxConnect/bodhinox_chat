// Backlog 276: shared by the /api/integrations/clevertap routes. The guards are the CRM settings ones (admin; for a change a live session,
// Origin and CSRF proof and a rate limit). Every answer is private, no-store; a refusal is a fixed code, never a passcode or CleverTap's text.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { crmAdminMutation } from '@/lib/integrations/crm/routes';
import { clevertapEnabled } from './config';
import { ClevertapRequestError, type ClevertapActor } from './connection';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY = 4_096;
export const clevertapNotFound = () => NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: NO_STORE });
export const clevertapJson = (body: unknown) => NextResponse.json(body, { headers: NO_STORE });

/** The JSON body, at most 4 KB; anything else is a 400 invalid_request. */
export async function readClevertapBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new ClevertapRequestError('invalid_request');
  try { return JSON.parse(text || 'null'); } catch { throw new ClevertapRequestError('invalid_request'); }
}

export function clevertapErrorResponse(error: unknown): NextResponse {
  if (error instanceof ClevertapRequestError) return NextResponse.json({ code: error.code }, { status: error.status, headers: NO_STORE });
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** One change by an admin who may also manage contacts: they start leaving for another service. 404 while switched off, except to disconnect. */
export async function clevertapChange(request: Request, work: (actor: ClevertapActor) => Promise<unknown>, whileOff = false): Promise<NextResponse> {
  if (!whileOff && !clevertapEnabled()) return clevertapNotFound();
  try {
    const actor = whileOff ? await crmAdminMutation(request) : await crmAdminMutation(request, 'admin');
    if (actor instanceof NextResponse) return actor;
    return clevertapJson(await work(actor));
  } catch (error) {
    return clevertapErrorResponse(error);
  }
}
