// GET /api/platform/support-inbox/[id] (platform staff with 'support') - 200 { thread }: one handed-off
//   Khaga Support thread with its messages and page annotations; opening it marks it seen by staff.
// POST (MFA-recent, CSRF-checked) - { message (1..4000) }: a staff reply the member sees in Messages;
//   the thread becomes open. 201 { id, thread }.
// PATCH (MFA-recent, CSRF-checked) - { status: 'open' | 'resolved' }. 200 { thread }.
// 400 invalid; 404 unknown or not handed off. Writes are audited without the message text.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { platformSupportReply, platformSupportSetStatus, platformSupportThread } from '@/lib/platform/support-inbox';
import { isSupportId, parseStaffReply, parseStaffStatus } from '@/lib/support/support-input';

const noStore = { 'Cache-Control': 'no-store' };
const invalid = () => NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
const unknown = () => NextResponse.json({ error: 'unknown_conversation', code: 'unknown_conversation' }, { status: 404, headers: noStore });
type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    await requirePlatformAdmin(request, { permission: 'support' });
    if (!isSupportId(id)) return unknown();
    return NextResponse.json({ thread: await platformSupportThread(id.toLowerCase()) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const admin = await requirePlatformAdmin(request, { permission: 'support', mutation: true });
    if (!isSupportId(id)) return unknown();
    const message = parseStaffReply(await request.json().catch(() => null));
    if (!message) return invalid();
    const replyId = await platformSupportReply(id.toLowerCase(), admin.email, message);
    return NextResponse.json({ id: replyId, thread: await platformSupportThread(id.toLowerCase()) }, { status: 201, headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function PATCH(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const admin = await requirePlatformAdmin(request, { permission: 'support', mutation: true });
    if (!isSupportId(id)) return unknown();
    const status = parseStaffStatus(await request.json().catch(() => null));
    if (!status) return invalid();
    await platformSupportSetStatus(id.toLowerCase(), admin.email, status);
    return NextResponse.json({ thread: await platformSupportThread(id.toLowerCase()) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
