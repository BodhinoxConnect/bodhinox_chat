// Shared answers of the tracked chat link routes.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { ChatLinkInputError } from './store';

export const noStore = { 'Cache-Control': 'private, no-store' };

/** The switch is off, or the link is not this workspace's. */
export const linkNotFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });

export function linkError(error: unknown): NextResponse {
  if (!(error instanceof ChatLinkInputError)) return toErrorResponse(error);
  const status = error.code.endsWith('_limit') ? 409 : error.code.endsWith('_not_found') ? 422 : 400;
  return NextResponse.json({ error: 'Invalid link', code: error.code }, { status, headers: noStore });
}

/** The JSON body, or null (validation then refuses it). */
export const jsonBody = (request: Request): Promise<unknown> => request.json().catch(() => null);
