// ie-g: shared by the /api/integrations/indiamart routes. The guards are the CRM settings ones (admin, and for a change a live session,
// Origin and CSRF proof and a rate limit). Every answer is private, no-store; a refusal is a fixed code, never a key or IndiaMART's text.
import { NextResponse } from 'next/server';
import { toErrorResponse } from '@/lib/auth/account';
import { IndiamartRequestError } from './connection';

export const INDIAMART_NO_STORE = { 'Cache-Control': 'private, no-store' };
const MAX_BODY = 4096;
export const indiamartNotFound = () => NextResponse.json({ error: 'Not found', code: 'not_found' }, { status: 404, headers: INDIAMART_NO_STORE });
export const indiamartJson = (body: unknown) => NextResponse.json(body, { headers: INDIAMART_NO_STORE });

/** The JSON body, at most 4 KB; anything else is a 400 invalid_request. */
export async function readIndiamartBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (Buffer.byteLength(text) > MAX_BODY) throw new IndiamartRequestError('invalid_request');
  try { return JSON.parse(text || 'null'); } catch { throw new IndiamartRequestError('invalid_request'); }
}

export function indiamartErrorResponse(error: unknown): NextResponse {
  if (error instanceof IndiamartRequestError) return NextResponse.json({ code: error.code }, { status: error.status, headers: INDIAMART_NO_STORE });
  const response = toErrorResponse(error);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}
