// PUT /api/notifications/sound: the signed-in member's own message sound (v3.0-g), { enabled: boolean, volume: 0..100 }.
//   200 { message_sound: { enabled, volume } }; 400 { error }. Any member; RLS (own_write) limits it to their own row.
//   It is read with GET /api/notifications/preferences. CSRF/mutation origin is enforced by src/proxy.ts.
//   Behind MESSAGE_SOUND_ENABLED (404 when off, before the session is read).
import { NextResponse } from 'next/server';

import { tenantOf } from '@/lib/audience/http';
import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { MessageSoundError, messageSoundEnabled, parseMessageSoundInput, saveMessageSound } from '@/lib/notifications/message-sound';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

const headers = { 'Cache-Control': 'private, no-store' };

export async function PUT(request: Request) {
  if (!messageSoundEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404, headers });
  try {
    const ctx = await getCurrentAccount();
    const limit = await checkRateLimit(`notifications:sound:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const sound = parseMessageSoundInput(await request.json().catch(() => null));
    return NextResponse.json({ message_sound: await saveMessageSound(tenantOf(ctx), sound) }, { headers });
  } catch (error) {
    if (error instanceof MessageSoundError) return NextResponse.json({ error: error.message }, { status: 400, headers });
    return toErrorResponse(error);
  }
}
