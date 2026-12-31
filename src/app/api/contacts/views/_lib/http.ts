/** What the saved view routes (A07, 176) share: off is a 404 before anything is read, then session, role, CSRF proof and rate limit. */
import type { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import { contactToolsEnabled } from '@/lib/contacts/tools-flag';
import { ContactViewError, MAX_CONTACT_VIEW_BODY } from '@/lib/contacts/views';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import type { TenantTransaction } from '@/lib/db/tenant';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { inTenantOpen, json, staffCaller, type StaffCaller } from '../../../appointments/_lib/http';

export const viewBody = (request: Request) => readJsonBody(request, MAX_CONTACT_VIEW_BODY);

/** One call by a member for their own views. `before` runs outside the transaction (the id, then the body). */
export async function ownViews<B, T>(request: Request, options: { mutation: boolean; status?: number },
  before: () => Promise<B>, work: (tx: TenantTransaction, caller: StaffCaller, input: B) => Promise<T>): Promise<NextResponse> {
  if (!contactToolsEnabled()) return json({ error: 'not_found', code: 'not_found' }, 404);
  try {
    const caller = await staffCaller(request, { min: 'viewer', mutation: options.mutation });
    if (options.mutation) {
      const limit = await checkRateLimit(`contacts:views:${caller.userId}`, RATE_LIMITS.send);
      if (!limit.success) return rateLimitResponse(limit);
    }
    const input = await before();
    return json(await inTenantOpen(caller, (tx) => work(tx, caller, input)), options.status);
  } catch (error) {
    if (error instanceof ContactViewError) return json({ error: error.code, code: error.code }, error.status);
    if (error instanceof ContractError) return error.status === 413 ? json({ error: 'too_large', code: 'too_large' }, 413) : json({ error: 'invalid_view', code: 'invalid_view' }, 400);
    return toErrorResponse(error);
  }
}
