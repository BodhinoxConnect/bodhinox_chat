// Shared answers of the admin routes under /api/account/incoming-hooks.
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { HookInputError } from './mapping';

export const noStore = { 'Cache-Control': 'private, no-store' };

/** The switch is off, or the link is not this workspace's. */
export const hookNotFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: noStore });

export function hookError(error: unknown): NextResponse {
  if (!(error instanceof HookInputError)) return toErrorResponse(error);
  const status = error.code === 'hook_limit' ? 409 : error.code.endsWith('_not_found') ? 422 : 400;
  return NextResponse.json({ error: 'Invalid link', code: error.code }, { status, headers: noStore });
}

/** A JSON object body, or an empty object (validation then refuses it). */
export async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
