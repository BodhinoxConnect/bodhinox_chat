// v2.4-g: shared by the /api/integrations/email-tools routes. The guards are the CRM settings ones (admin, and for a change a live session,
// Origin and CSRF proof and a rate limit). Every answer is private, no-store; a refusal is a fixed code, never a key or Mailchimp's text.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { EmailToolRequestError } from './connection';

export const EMAIL_TOOL_NO_STORE = { 'Cache-Control': 'private, no-store' };
export const MAX_EMAIL_TOOL_BODY = 4096;
export const emailToolNotFound = () => NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: EMAIL_TOOL_NO_STORE });
export const emailToolJson = (body: unknown) => NextResponse.json(body, { headers: EMAIL_TOOL_NO_STORE });

/** The JSON body, at most 4 KB; anything else is a 400 invalid_request. */
export async function readEmailToolBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > MAX_EMAIL_TOOL_BODY) throw new EmailToolRequestError('invalid_request');
  try { return JSON.parse(text || 'null'); } catch { throw new EmailToolRequestError('invalid_request'); }
}

export function emailToolErrorResponse(error: unknown): NextResponse {
  if (error instanceof EmailToolRequestError) return NextResponse.json({ code: error.code }, { status: error.status, headers: EMAIL_TOOL_NO_STORE });
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
