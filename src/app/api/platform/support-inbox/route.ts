// GET /api/platform/support-inbox?filter=waiting|open|resolved|all&before=<iso> (platform staff with
//   'support') - 200 { conversations, waiting, nextBefore }: Khaga Support threads members handed to
//   a person, newest activity first, 50 a page. 400 invalid filter or date.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformSupportInbox, platformSupportWaiting, SUPPORT_INBOX_PAGE } from '@/lib/platform/support-inbox';
import { isInboxFilter } from '@/lib/support/support-input';

const noStore = { 'Cache-Control': 'no-store' };

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request, { permission: 'support' });
    const url = new URL(request.url);
    const filter = url.searchParams.get('filter') ?? 'waiting';
    const before = url.searchParams.get('before');
    if (!isInboxFilter(filter) || (before !== null && Number.isNaN(Date.parse(before))))
      return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    const [conversations, waiting] = await Promise.all([
      platformSupportInbox(filter, before ? new Date(before).toISOString() : null), platformSupportWaiting(),
    ]);
    const nextBefore = conversations.length === SUPPORT_INBOX_PAGE ? conversations[conversations.length - 1].lastMessageAt : null;
    return NextResponse.json({ conversations, waiting, nextBefore }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
