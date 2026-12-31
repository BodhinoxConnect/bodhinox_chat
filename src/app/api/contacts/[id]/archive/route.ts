// POST /api/contacts/[id]/archive { archived: boolean } — archive (true) or restore (false) one contact (A07, 152). Agents and above, as for
//   delete. Archiving ends the contact's running sequences; restoring starts none. Audited as contacts.archived / contacts.restored.
//   200 { contact: { id, name, phone, archived_at, archived_by, updated_at }, sequences_ended }; repeating it changes nothing.
//   400 invalid_request; 401; 403 (viewer, or a failed Origin/CSRF check); 413 too_large; 429 (60 a minute).
//   404 not_found for another workspace's contact, and for everything while CONTACT_ARCHIVE_ENABLED is off.
export const runtime = 'nodejs';

import { toErrorResponse } from '@/lib/auth/account';
import { archiveContact } from '@/lib/contacts/archive';
import { contactArchiveEnabled } from '@/lib/contacts/tools-flag';
import { readJsonBody } from '@/lib/data/body';
import { ContractError } from '@/lib/data/contracts';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { isId, json, staffCaller } from '../../../appointments/_lib/http';

const refuse = (code: string, status: number) => json({ error: code, code }, status);

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!contactArchiveEnabled()) return refuse('not_found', 404);
  try {
    const caller = await staffCaller(request, { min: 'agent', mutation: true });
    const limit = await checkRateLimit(`contacts:archive:${caller.userId}`, RATE_LIMITS.send);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    if (!isId(id)) return refuse('not_found', 404);
    const body = (await readJsonBody(request, 1024)) as { archived?: unknown } | null;
    if (typeof body?.archived !== 'boolean') return refuse('invalid_request', 400);
    const done = await archiveContact(caller.tenant, id, body.archived);
    return done ? json(done) : refuse('not_found', 404);
  } catch (error) {
    if (error instanceof ContractError) return error.status === 413 ? refuse('too_large', 413) : refuse('invalid_request', 400);
    return toErrorResponse(error);
  }
}
