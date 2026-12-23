// GET /api/chat-exports/{id}/download: streams one prepared chat export (v3.0-f; 404 while CHAT_EXPORT_V2_ENABLED is
// off). The link in the "ready" email lands here and needs a session. Only the member who asked, agent and above, while
// they can still see the chat; every download is audited before the file is sent. 404 unknown, someone else's, another
// workspace's or a chat no longer visible; 409 not_ready (or its 24 hours are over, or the file is gone), and not_available when the file
// holds more than the member may see now.
import { NextResponse } from 'next/server';

import { ForbiddenError, toErrorResponse } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { requireSession } from '@/lib/auth/session';
import { ChatExportError, openChatExportDownload } from '@/lib/inbox/chat-export';
import { getChatExportFile } from '@/lib/inbox/chat-export-storage';
import { chatExportV2Enabled } from '@/lib/inbox/chat-export-switch';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { isMissingObject } from '@/lib/storage/server';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!chatExportV2Enabled()) return NextResponse.json({ error: 'not_found' }, { status: 404, headers: NO_STORE });
  try {
    const session = await requireSession(request);
    if (!hasMinRole(session.role, 'agent')) throw new ForbiddenError();
    const limit = await checkRateLimit(`chatExportDownload:${session.userId}`, { limit: 30, windowMs: 60_000 });
    if (!limit.success) return rateLimitResponse(limit);
    const { objectKey, fileName, contentType } = await openChatExportDownload(session, (await params).id);
    const file = await getChatExportFile(session.accountId, objectKey).catch((error: unknown) => {
      throw isMissingObject(error) ? new ChatExportError('not_ready') : error;
    });
    return new Response(file, {
      headers: {
        ...NO_STORE,
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof ChatExportError) return NextResponse.json({ error: error.code }, { status: error.status, headers: NO_STORE });
    return toErrorResponse(error);
  }
}
