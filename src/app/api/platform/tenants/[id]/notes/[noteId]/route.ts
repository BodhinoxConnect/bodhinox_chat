// DELETE /api/platform/tenants/:id/notes/:noteId (any console role; MFA-recent, CSRF-checked, rate-limited) - deletes
//   one of the signed-in admin's own notes; recorded in the platform audit trail by id and length only.
//   200 { deleted: true }; 404 when the note does not exist or another admin wrote it.

import { NextResponse } from 'next/server';
import { platformErrorResponse, requirePlatformAdmin } from '@/lib/platform/auth';
import { deleteNote } from '@/lib/platform/notes';
import { isUuid } from '@/lib/platform/tenants';

const noStore = { 'Cache-Control': 'no-store' };
const notFound = () => NextResponse.json({ error: 'not_found', code: 'not_found' }, { status: 404, headers: noStore });

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; noteId: string }> }) {
  try {
    const admin = await requirePlatformAdmin(request, { permission: 'read', mutation: true });
    const { id, noteId } = await params;
    if (!isUuid(id) || !isUuid(noteId)) return notFound();
    return (await deleteNote(admin, noteId.toLowerCase())) ? NextResponse.json({ deleted: true }, { headers: noStore }) : notFound();
  } catch (error) {
    return platformErrorResponse(error);
  }
}
