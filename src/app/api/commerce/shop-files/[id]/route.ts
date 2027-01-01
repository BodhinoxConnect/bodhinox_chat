// GET    /api/commerce/shop-files/<id> — where a library file is used in the shop (agents and above). 200 { uses }.
// DELETE /api/commerce/shop-files/<id> — remove it from the library (admins, or the agent who uploaded it).
//   200 { outcome: 'deleted' } when nothing uses it; { outcome: 'hidden' } when something does: the file then stays
//   stored, so the shop keeps showing it. `web_forms` as in DELETE /api/media/library/<id>. Listing and uploading are /api/media/library.

import { NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth/account';
import { ForbiddenError } from '@/lib/auth/errors';
import { hasMinRole } from '@/lib/auth/roles';
import { assertMutation, requireSession } from '@/lib/auth/session';
import { tenantOf } from '@/lib/audience/http';
import { fileUses, prepareShopFileDelete } from '@/lib/commerce/shop-files';
import { webFormsAnswer } from '@/lib/inbox/media-library';
import { mediaLibraryErrorResponse } from '@/lib/inbox/media-library-http';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import { removeMedia } from '@/lib/storage/server';

export const runtime = 'nodejs';
type Params = { params: Promise<{ id: string }> };
const noStore = { 'Cache-Control': 'private, no-store' };

export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = await requireRole('agent');
    const { id } = await params;
    return NextResponse.json({ uses: await fileUses(tenantOf(ctx), id) }, { headers: noStore });
  } catch (error) {
    return mediaLibraryErrorResponse(error);
  }
}

export async function DELETE(request: Request, { params }: Params) {
  try {
    const ctx = await requireSession(request);
    await assertMutation(request, ctx);
    if (!hasMinRole(ctx.role, 'agent')) throw new ForbiddenError('Deleting media requires an agent role');
    const limit = await checkRateLimit(`commerce:shop-files:${ctx.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);
    const { id } = await params;
    const decision = await prepareShopFileDelete(ctx, id, { userId: ctx.userId, role: ctx.role });
    if (decision.outcome === 'remove') {
      try {
        await removeMedia(ctx, decision.bucket, decision.objectKey);
      } catch (error) {
        // The row is already gone from the library; a leftover object is a storage nit, not a user error.
        console.error('Media library object removal failed', error instanceof Error ? error.name : 'unknown');
      }
    }
    return NextResponse.json({ outcome: decision.outcome === 'remove' ? 'deleted' : 'hidden', ...webFormsAnswer(ctx, decision) }, { headers: noStore });
  } catch (error) {
    return mediaLibraryErrorResponse(error);
  }
}
