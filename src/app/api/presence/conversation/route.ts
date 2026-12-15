// POST /api/presence/conversation (v1.1-f, switch INBOX_COLLISION_ENABLED) — the caller's beat on a
// chat and who else is there.
//   Body { conversation_id: uuid | null, state: 'viewing' | 'typing' | 'stopped' | 'left' }
//   (state is ignored when conversation_id is null: nothing is written, only the busy list answers).
//   200 { others: [{ name, typing }], busy: [conversation id] } with Cache-Control private, no-store.
//   Names only: no user ids, emails or avatars. The member is the session user, never an input.
// While the switch is off: 404 { error: 'not_found' } before the session is read.
// Any member (viewer and up) may beat; 'typing' needs agent and up (403 { error: 'forbidden' }).
// 400 { error: 'invalid' } on a bad body; 429 past 60 beats a minute per member. An unknown chat,
// another workspace's chat and a chat hidden by agent visibility or channel access are all 404.
// Mutation origin/CSRF is enforced for every /api mutation by src/proxy.ts and the session check.
// Never logs the body, names or conversation ids.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { hasMinRole } from '@/lib/auth/roles';
import { tenantOf } from '@/lib/audience/http';
import { beatConversationPresence } from '@/lib/inbox/conversation-presence';
import { inboxCollisionEnabled, parsePresenceBody, PRESENCE_RATE_LIMIT } from '@/lib/inbox/conversation-presence-shared';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit';

export async function POST(request: Request) {
  if (!inboxCollisionEnabled()) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  try {
    const ctx = await requireRole('viewer');
    const limit = await checkRateLimit(`presence:conversation:${ctx.userId}`, PRESENCE_RATE_LIMIT);
    if (!limit.success) return rateLimitResponse(limit);
    const input = parsePresenceBody(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ error: 'invalid' }, { status: 400 });
    if (input.state === 'typing' && !hasMinRole(ctx.role, 'agent')) {
      return NextResponse.json({ error: 'forbidden' }, { status: 403 });
    }
    const result = await beatConversationPresence(tenantOf(ctx), input);
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return labelErrorResponse(error);
  }
}
