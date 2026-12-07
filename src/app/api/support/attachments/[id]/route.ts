// GET /api/support/attachments/[id] - the file's bytes for a member who may see it: their own draft,
//   or a file on a thread they can see (owners and admins: teammates' threads too). Images inline,
//   everything else as a download; nosniff, CSP default-src 'none'; sandbox, no caching. 404 otherwise
//   (another workspace's, a teammate's draft, or unknown).
// DELETE /api/support/attachments/[id] - the uploader (Origin + CSRF) removes a draft file before
//   sending it. 200 { ok }; 404 for anything else (a sent file stays with its message).

import { NextResponse } from 'next/server';
import { deleteSupportDraftFile, readSupportFile } from '@/lib/support/attachments';
import { isSupportId } from '@/lib/support/support-input';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';
type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request);
    if (!isSupportId(id)) throw new SupportError('not_found');
    const file = await readSupportFile(ctx, id.toLowerCase());
    return new Response(file.body, { status: 200, headers: file.headers });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const { id } = await params;
    const ctx = await supportMember(request, { write: true });
    if (!isSupportId(id)) throw new SupportError('not_found');
    await deleteSupportDraftFile(ctx, id.toLowerCase());
    return NextResponse.json({ ok: true }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
