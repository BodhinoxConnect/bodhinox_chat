// POST /api/conversations/{id}/exports: prepares a chat export in the background (v3.0-f; 404 while
// CHAT_EXPORT_V2_ENABLED is off). Agent and above, with the CSRF and origin check.
// Body { format, from?, to?, media?, email? }: csv, xlsx or txt; local days; a zip with the photos and files; a link by
// email to the member's own sign-in address (never an address from the request, so any other key is refused).
// 202 { export } once the row and its job are committed. 400 invalid_request | email_unavailable, 404 not_found,
// 429 too_many_pending, 503 storage_not_configured.
import { NextResponse } from 'next/server';

import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { ChatExportError, requestChatExport } from '@/lib/inbox/chat-export';
import { chatExportV2Enabled } from '@/lib/inbox/chat-export-switch';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'private, no-store' };
const KEYS = new Set(['format', 'from', 'to', 'media', 'email']);
const MAX_BODY = 2048;

async function readRequest(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(await readBoundedBody(request, MAX_BODY)));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof BodyTooLargeError) throw new ChatExportError('invalid_request');
    throw error;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).every((key) => KEYS.has(key)))
    throw new ChatExportError('invalid_request');
  return body as Record<string, unknown>;
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!chatExportV2Enabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    await assertMutation(request, session);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError();
    const limit = await checkRateLimit(`chatExportRequest:${session.userId}`, { limit: 10, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await context.params;
    const created = await requestChatExport(session, id, await readRequest(request));
    return NextResponse.json({ export: created }, { status: 202, headers: NO_STORE });
  } catch (error) {
    if (error instanceof ChatExportError) return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
