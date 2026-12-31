// Shared by the two address routes: the switch, a live session with at least the role agent in the area Shop, the Origin and
// CSRF check and a rate limit for each member, one for reading and one for changes.
import { storeErrorResponse } from '@/lib/commerce/store-settings';
import type { ContactAddresses } from '@/lib/commerce/contact-addresses';
import type { StaffContext } from '@/lib/commerce/order-lifecycle';
import { contactAddressesEnabled } from '@/lib/contacts/tools-flag';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { json, staffCaller } from '../../../appointments/_lib/http';

export const refuse = (code: string, status: number) => json({ error: code, code }, status);

/** Every field at its longest is about 1,000 characters. */
export const addressBody = (request: Request) => readJsonBody(request, 8192);

export async function addressRoute(request: Request, status: number, work: (ctx: StaffContext) => Promise<ContactAddresses>) {
  if (!contactAddressesEnabled()) return refuse('not_found', 404);
  try {
    const mutation = request.method !== 'GET';
    const { tenant } = await staffCaller(request, { min: 'agent', mutation });
    const limit = await checkRateLimit(`contacts:addresses:${mutation ? 'write' : 'read'}:${tenant.userId}`,
      mutation ? RATE_LIMITS.send : { limit: 120, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    return json(await work(tenant), status);
  } catch (error) {
    if (error instanceof ContractError) return error.status === 413 ? refuse('too_large', 413) : refuse('invalid', 400);
    return storeErrorResponse(error);
  }
}
