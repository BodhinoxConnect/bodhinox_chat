// Answers shared by the closing reason routes (A04, 229).
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { CloseReasonError } from './close-reasons';

export const noStore = { 'Cache-Control': 'private, no-store' };
export const closeToolsOff = () => NextResponse.json({ error: 'Not found', code: 'not_available' }, { status: 404, headers: noStore });

export function closeReasonError(error: unknown): NextResponse {
  if (error instanceof CloseReasonError)
    return NextResponse.json({ error: error.code, code: error.code }, { status: error.status, headers: noStore });
  return toErrorResponse(error);
}
