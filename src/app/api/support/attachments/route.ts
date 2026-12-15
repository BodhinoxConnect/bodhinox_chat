// GET /api/support/attachments - any member: { attachments }, their own draft files and screenshots
//   (not yet sent), oldest first.
// POST /api/support/attachments - any member (Origin + CSRF, upload rate limit): multipart { file,
//   kind? ('file' | 'screenshot') } stores one draft file for the next message. Allowed: png, jpeg,
//   webp, gif, pdf, txt, csv, log, json, docx, xlsx, mp4, webm, at most 10 MB; the bytes must be what
//   the name and type claim. Images are re-encoded (metadata stripped); a screenshot becomes WebP of at
//   most 1600x1200 and 1 MB. 201 { attachment }; 400 invalid; 409 draft_limit (30 drafts); 413
//   too_large; 415 unsupported_type / type_mismatch; 422 unreadable; 503 storage_unavailable.

import { NextResponse } from 'next/server';
import { BodyTooLargeError, readBoundedBody } from '@/lib/api/bounded-body';
import { listSupportDraftFiles, uploadSupportFile } from '@/lib/support/attachments';
import { SUPPORT_FILE_LIMITS } from '@/lib/support/file-sniff';
import { NO_STORE, SupportError, supportErrorResponse } from '@/lib/support/support';
import { supportMember } from '@/lib/support/routes';

export const runtime = 'nodejs';

/** Room for the multipart envelope around the largest allowed file. */
const ENVELOPE_BYTES = 64 * 1024;

export async function GET(request: Request) {
  try {
    const ctx = await supportMember(request);
    return NextResponse.json({ attachments: await listSupportDraftFiles(ctx) }, { headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const ctx = await supportMember(request, { bucket: 'upload' });
    const bytes = await readBoundedBody(request, SUPPORT_FILE_LIMITS.fileBytes + ENVELOPE_BYTES).catch((error: unknown) => {
      throw error instanceof BodyTooLargeError ? new SupportError('too_large') : error;
    });
    const form = await new Response(bytes, { headers: { 'Content-Type': request.headers.get('Content-Type') || '' } })
      .formData().catch(() => null);
    const file = form?.get('file');
    const kind = form?.get('kind') ?? 'file';
    if (!(file instanceof File) || (kind !== 'file' && kind !== 'screenshot')) throw new SupportError('invalid');
    if ([...form!.keys()].some((key) => key !== 'file' && key !== 'kind')) throw new SupportError('invalid');
    if (file.size > SUPPORT_FILE_LIMITS.fileBytes) throw new SupportError('too_large');
    const attachment = await uploadSupportFile(ctx, { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name, type: file.type }, kind);
    return NextResponse.json({ attachment }, { status: 201, headers: NO_STORE });
  } catch (error) {
    return supportErrorResponse(error);
  }
}
