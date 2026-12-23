// GET /api/chat-exports[?conversation=<uuid>]: the signed-in member's own latest 10 chat exports and what the export
// window may offer (v3.0-f). Agent and above. 404 while CHAT_EXPORT_V2_ENABLED is off, which is how the browser knows
// to download the CSV as before. Never returns a storage key or a contact's name.
import { NextResponse } from 'next/server';

import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import {
  CHAT_EXPORT_LINK_HOURS, CHAT_EXPORT_MAX_MEDIA_BYTES, CHAT_EXPORT_SYNC_MESSAGES, ChatExportError, chatExportMail, listChatExports,
} from '@/lib/inbox/chat-export';
import { CHAT_EXPORT_FORMATS, chatExportV2Enabled } from '@/lib/inbox/chat-export-switch';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request) {
  if (!chatExportV2Enabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError();
    const limit = await checkRateLimit(`chatExportList:${session.userId}`, { limit: 60, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const exports = await listChatExports(session, new URL(request.url).searchParams.get('conversation'));
    return NextResponse.json({
      exports,
      emailAvailable: chatExportMail() !== null,
      formats: CHAT_EXPORT_FORMATS,
      syncLimit: CHAT_EXPORT_SYNC_MESSAGES,
      mediaLimitMb: CHAT_EXPORT_MAX_MEDIA_BYTES / (1024 * 1024),
      linkHours: CHAT_EXPORT_LINK_HOURS,
    }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ChatExportError) return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
