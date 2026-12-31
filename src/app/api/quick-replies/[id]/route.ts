import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { validateInteractivePayload } from '@/lib/whatsapp/interactive';
import { assertInteractiveTargets } from '@/lib/whatsapp/interactive-actions';
import { tenantOf } from '@/lib/audience/http';
import { validateWrite } from '@/lib/data/contracts';
import { withTenant } from '@/lib/db/tenant';
import {
  parseQuickReplyExtras,
  QuickReplyError,
  quickReplyData,
  quickReplyErrorResponse,
  resolveQuickReplyFiles,
  storedFiles,
} from '@/lib/inbox/quick-reply-files';
import { isMediaId as isUuid } from '@/lib/inbox/media-library';
import { getT } from '@/lib/i18n/translate';
import { dropReplyMedia, saveMediaReply } from '@/lib/inbox/quick-reply-media';
import { CAPTION_TOO_LONG, quickReplyMediaEnabled, REPLY_CAPTION_MAX } from '@/lib/inbox/quick-reply-media-flag';
import { mediaLibraryErrorResponse } from '@/lib/inbox/media-library-http';

const t = getT('Api');

// Role and RLS both apply; another member's private reply is not found, for
// admins too. PATCH takes two optional fields while INBOX_COMPOSER_TOOLS_ENABLED
// is on (404 when it is off): file_ids replaces the files of a text reply (one it
// already holds may stay after it left the library), and private: false shares a
// private reply. A shared reply never becomes private (409): an AI agent may use it.

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const body = await request.json().catch(() => null);
  if (!body)
    return NextResponse.json(
      { error: t('common.invalidJson') },
      { status: 400 }
    );

  let extras;
  try {
    extras = parseQuickReplyExtras(body);
  } catch (err) {
    return quickReplyErrorResponse(err);
  }

  const update: Record<string, unknown> = {};
  if (typeof body.title === 'string') {
    const title = body.title.trim();
    if (!title)
      return NextResponse.json(
        { error: t('common.titleEmpty') },
        { status: 400 }
      );
    update.title = title;
  }

  // S12: a file of the media library, checked and written in one transaction.
  if (body.kind === 'media' && quickReplyMediaEnabled()) {
    try {
      const saved = await saveMediaReply(tenantOf(ctx), update.title as string | undefined, body, extras, id);
      return saved ? NextResponse.json({ ok: true }) : NextResponse.json({ error: t('common.notFound') }, { status: 404 });
    } catch (err) {
      return mediaLibraryErrorResponse(err);
    }
  }

  // When `kind` is supplied (e.g. the editor flips Text ↔ Interactive), it
  // drives which content column is authoritative and the other is cleared —
  // otherwise a switched row keeps a stale payload the picker mis-routes on.
  if ('kind' in body) {
    if (body.kind !== 'text' && body.kind !== 'interactive') {
      return NextResponse.json(
        { error: t('quickReplies.kindInvalid') },
        { status: 400 }
      );
    }
    update.kind = body.kind;
    if (body.kind === 'interactive') {
      const result = validateInteractivePayload(body.interactive_payload);
      if (!result.ok)
        return NextResponse.json({ error: result.error }, { status: 400 });
      try { await assertInteractiveTargets(ctx.db, ctx.accountId, body.interactive_payload, { refuseOwnScope: true }); }
      catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Quick reply configuration is unavailable.' }, { status: 400 }); }
      update.interactive_payload = body.interactive_payload;
      update.content_text = null;
    } else {
      const text =
        typeof body.content_text === 'string' ? body.content_text : '';
      // Without text the reply needs a file; checked below, with the row.
      update.content_text = text.trim() ? text : null;
      update.interactive_payload = null;
    }
  } else {
    // No kind change — allow partial edits of whichever field the row uses.
    if ('content_text' in body) update.content_text = body.content_text ?? null;
    if ('interactive_payload' in body) {
      if (body.interactive_payload != null) {
        const result = validateInteractivePayload(body.interactive_payload);
        if (!result.ok) {
          return NextResponse.json({ error: result.error }, { status: 400 });
        }
        try { await assertInteractiveTargets(ctx.db, ctx.accountId, body.interactive_payload, { refuseOwnScope: true }); }
        catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : 'Quick reply configuration is unavailable.' }, { status: 400 }); }
      }
      update.interactive_payload = body.interactive_payload ?? null;
    }
  }

  if (Object.keys(update).length === 0 && !Object.keys(extras).length) {
    return NextResponse.json({ ok: true });
  }

  try {
    if (Object.keys(update).length) validateWrite('quick_replies', update, ctx, false, 'update');
    await withTenant(tenantOf(ctx), async (tx) => {
      const [row] = isUuid(id)
        ? await tx.$queryRaw<{ kind: string; content_text: string | null; files: unknown; owner_user_id: string | null }[]>`
          SELECT kind, content_text, files, owner_user_id::text AS owner_user_id FROM quick_replies
          WHERE account_id=${ctx.accountId}::uuid AND id=${id}::uuid FOR UPDATE`
        : [];
      if (!row) throw new QuickReplyError('not_found', 404, t('common.notFound'));
      if (extras.private && !row.owner_user_id)
        throw new QuickReplyError('already_shared', 409, 'A shared reply cannot be made private.');

      const current = storedFiles(row.files);
      const text = (update.kind ?? row.kind) === 'text';
      if (!text && extras.fileIds?.length)
        throw new QuickReplyError('files_text_only', 400, 'Only a text reply can hold files.');
      const files = !text ? [] : extras.fileIds ? await resolveQuickReplyFiles(tx, ctx, extras.fileIds, current) : current;
      const content = 'content_text' in update ? update.content_text : row.content_text;
      // S12: a reply that became text or buttons has no file any more; the text of one that stays a media reply is its caption.
      if (update.kind && quickReplyMediaEnabled()) await dropReplyMedia(tx, ctx.accountId, id);
      if (!update.kind && row.kind === 'media' && typeof update.content_text === 'string' && update.content_text.length > REPLY_CAPTION_MAX)
        throw new QuickReplyError('caption_too_long', 400, CAPTION_TOO_LONG);
      if (text && ('kind' in update || extras.fileIds) && !files.length && !(typeof content === 'string' && content.trim()))
        throw new QuickReplyError('content_required', 400, t('quickReplies.contentTextRequired'));

      await tx.quick_replies.updateMany({
        where: { id, account_id: ctx.accountId },
        data: { ...quickReplyData(update), files, ...(extras.private === false ? { owner_user_id: null } : {}) },
      });
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return quickReplyErrorResponse(err);
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  let ctx;
  try {
    ctx = await requireRole('agent');
  } catch (err) {
    return toErrorResponse(err);
  }

  const { data, error } = await ctx.db
    .from('quick_replies')
    .delete()
    .eq('id', id)
    .eq('account_id', ctx.accountId)
    .select('id');
  if (error)
    return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length)
    return NextResponse.json({ error: t('common.notFound') }, { status: 404 });
  return NextResponse.json({ ok: true });
}
