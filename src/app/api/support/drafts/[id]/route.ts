// PATCH /api/support/drafts/[id] - the note's author (Origin + CSRF): { note } edits it. 200 { draft }.
// DELETE /api/support/drafts/[id] - the note's author (Origin + CSRF) deletes it and its draft
//   screenshot. 200 { ok }. Anyone else's note (a teammate's or another workspace's) is 404.

import { NextResponse } from 'next/server';
import { deleteSupportDraft, updateSupportDraft } from '@/lib/support/drafts';
import { isSupportId, parseDraftUpdate } from '@/lib/support/support-input';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';
type Params = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    const input = parseDraftUpdate(await request.json().catch(() => null));
    if (!input) throw new SupportError('invalid');
    return NextResponse.json({ draft: await updateSupportDraft(ctx, id.toLowerCase(), input.note) }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    await deleteSupportDraft(ctx, id.toLowerCase());
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
