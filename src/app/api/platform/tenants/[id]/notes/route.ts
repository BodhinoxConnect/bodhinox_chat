// GET /api/platform/tenants/:id/notes (any console role) - 200 { notes }: the workspace's private staff notes,
//   newest first (author email, text, time, mine = written by the signed-in admin). Never shown to the workspace.
// POST (any console role; MFA-recent, CSRF-checked, rate-limited) - { body: 1..2000 characters } - 200 { note }.
//   Staff text about the account, never copied customer content. Recorded in the platform audit trail by id and
//   length only. 400 invalid; 404 unknown workspace.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { addNote, listNotes, parseNote } from '@/lib/platform/notes';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const notFound = () => NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    return NextResponse.json({ notes: await listNotes(admin, id.toLowerCase()) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'read', mutation: true });
    const { id } = await params;
    if (!isUuid(id)) return notFound();
    const body = parseNote(await request.json().catch(() => null));
    if (body === null) return NextResponse.json({ error: 'invalid', code: 'invalid' }, { status: 400, headers: noStore });
    // An unknown workspace: unknown_account from the database, answered 404.
    return NextResponse.json({ note: await addNote(admin, id.toLowerCase(), body) }, { headers: noStore });
  } catch (error) {
    return platformErrorResponse(error);
  }
}
