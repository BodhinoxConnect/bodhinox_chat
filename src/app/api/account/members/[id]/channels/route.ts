// PUT /api/account/members/:id/channels (admins and owners) — per-channel team access.
//   { mode: 'all' } gives the member every channel (the default);
//   { mode: 'selected', whatsapp: uuid[], instagram: uuid[] } limits the member to those
//   WhatsApp numbers and Instagram accounts (an empty list: no channels). Ids that are not
//   this workspace's are dropped. Limits which chats the member can see and answer
//   (src/lib/inbox/channel-access.ts); campaign sending follows it too; contacts, flows and settings are not limited.
//   While WEBCHAT_ENABLED is on (v1.2-w3), `webchat: boolean` in a 'selected' body lets the member
//   see every website chat (default false), and the answer carries it; off, it is ignored and the
//   stored value is left alone.
//   While MESSENGER_ENABLED is on (v2.3-f), `messenger: uuid[]` (messenger_pages ids) lets the member see the
//   chats of those Facebook Pages, and the answer carries it; off, or left out, the stored Pages stay as they are.
//   200 { channels: { whatsapp, instagram, messenger?, webchat? } | null } (null: every channel);
//   400 invalid_request / not_restrictable (owners and admins always have every channel);
//   403 owner_only (an admin, for a member whose custom role is based on admin);
//   404 not a member of this workspace. Audit-logged as members.channels_updated.
// `:id` is the member's user id. Runs as the caller inside withTenant (RLS: admin writes only).
// CSRF/mutation origin is enforced by src/proxy.ts.
import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { ChannelAccessError, parseChannelAccessInput, setMemberChannels } from '@/lib/inbox/channel-access';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

type Params = { params: Promise<{ id: string }> };
const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await requireRole('admin');
    const limit = await checkRateLimit(`admin:memberChannels:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parseChannelAccessInput(await request.json().catch(() => null));
    const channels = await setMemberChannels({ ...tenantOf(ctx), userId: ctx.userId }, id, input);
    return NextResponse.json({ channels }, { headers });
  } catch (error) {
    if (error instanceof ChannelAccessError)
      return NextResponse.json({ error: error.code, code: error.code }, { status: error.status, headers });
    return toErrorResponse(error);
  }
}
