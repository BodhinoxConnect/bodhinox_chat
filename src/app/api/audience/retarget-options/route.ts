// GET /api/audience/retarget-options — what the segment builder offers for the v3.1-b conditions (agents and above).
//   no query          { forms: [{ id, name, questions: [{ id, label, options: [{ id, title }] }] }] } (choice questions only)
//   ?broadcastId=...  { buttons: string[] }: the reply-button labels of that campaign
// 404 while AUDIENCE_TOOLS_ENABLED is off, before the session is read.
import { NextResponse } from 'next/server';
import { audienceError, tenantOf } from '@/lib/audience/http';
import { campaignButtons, choiceForms } from '@/lib/audience/retarget-options';
import { audienceToolsEnabled } from '@/lib/audience/tools-flag';
import { requireRole } from '@/lib/auth/account';

export const runtime = 'nodejs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers = { 'Cache-Control': 'private, no-store' };
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers });

export async function GET(request: Request) {
  if (!audienceToolsEnabled()) return notFound();
  try {
    const ctx = await requireRole('agent');
    const broadcastId = new URL(request.url).searchParams.get('broadcastId');
    if (broadcastId === null) return NextResponse.json({ forms: await choiceForms(tenantOf(ctx)) }, { headers });
    if (!UUID.test(broadcastId)) return notFound();
    return NextResponse.json({ buttons: await campaignButtons(tenantOf(ctx), broadcastId) }, { headers });
  } catch (err) {
    return audienceError(err);
  }
}
