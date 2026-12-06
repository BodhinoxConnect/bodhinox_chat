// GET /api/inbox/pins (any member) — the caller's pinned chats they may still see, newest
//   first: 200 { pins: [{ conversation_id, pinned_at }] }. Pins are personal (owner decision
//   D1); pin and unpin through /api/conversations/{id}/pin.
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { tenantOf } from '@/lib/audience/http';
import { labelErrorResponse } from '@/lib/inbox/labels';
import { listPins } from '@/lib/inbox/pins';

export async function GET() {
  try {
    const ctx = await requireRole('viewer');
    return NextResponse.json({ pins: await listPins(tenantOf(ctx)) }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return labelErrorResponse(error);
  }
}
