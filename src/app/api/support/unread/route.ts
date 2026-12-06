// GET /api/support/unread - any member: { unread }, how many of their own Khaga Support threads
//   have a reply they have not seen (the count on the sidebar Support button).

import { NextResponse } from 'next/server';
import { NO_STORE, supportErrorResponse, supportUnread } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

export async function GET(request: Request) {
  try {
    const ctx = await supportMember(request);
    return NextResponse.json({ unread: await supportUnread(ctx) }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
